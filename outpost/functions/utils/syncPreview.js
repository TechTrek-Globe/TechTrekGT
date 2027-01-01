/**
 * syncPreview.js - Unified diff preview, stale-preview guard, apply, and guarded undo engine.
 *
 * Used identically by the UI, Muse API, sync-item, revise-item, reprice-apply, bulk-update,
 * reconcile-inventory, and sync-undo. Zero bypass paths.
 */

import {
  SYNC_OPERATIONS,
  OUTPOST_ONLY_SET,
  EBAY_AUTHORITATIVE_SET,
  PUSH_PROTECTED_SET,
  canonicalizeJson,
  canonicalizeSyncFieldName,
  canonicalizeSelectedFields,
  valuesEqual,
  sha256Hex,
  createPreviewToken,
  verifyPreviewToken,
  evaluateFieldRiskFlags,
  buildConfirmSummary,
  makeDiffField,
  checkDuplicateItemConflicts,
  resolveItemEffectiveFloor
} from './syncModel.js';
import {
  createOperationId,
  writeSyncAudit,
  buildAuditStatement,
  findIdempotentAudit,
  extractEbayError,
  getAuditOperation,
  findUndoRecordForOperation
} from './syncAudit.js';
import {
  SNAPSHOT_FIELDS,
  compareThreeWay,
  advanceBaselineSafe,
  normalizeSnapshotFieldValue,
  getHashPayloadForField,
  valuesEqualNormalized,
  normalizeAspectKeyAlias,
  normalizeConditionDescriptionForSnapshot,
  stripPlaceholderBrandFromDescription,
  isConditionDescriptionUnsupported,
  evaluateConditionDescriptionNonPersistence
} from './syncSnapshot.js';
import {
  INVENTORY_CONDITION_ENUMS,
  OUTPOST_LABEL_BY_ENUM,
  resolveInventoryConditionEnum
} from './ebayConditionPolicy.js';
import {
  getInventoryItemBySku,
  getInventoryOffersBySku,
  createOrReplaceInventoryItem,
  updateOffer,
  bulkUpdateEbayPriceQuantity,
  fetchEbayItemSnapshot,
  normalizeHttps
} from '../api/ebay/tokenHelper.js';
import { sanitizeEbayDescription, cleanBrandValue } from '../../src/utils/ebayTemplate.js';
import { EBAY_FIELD_LIMITS } from '../../src/utils/ebayFieldLimits.js';
import { detectAspectValueCorruption } from '../../src/utils/ebayAspectsForm.js';
import {
  resolveOutpostComparableAspects,
  resolveEffectiveItemBrand,
  isBrandRequiredByCategory,
  stripPlaceholderBrandFromAspects,
  resolveAspectFieldForName
} from './ebayAspects.js';
import {
  validateAspectSemantics,
  classifySemanticAspectRemovals,
  isBlankSyncFieldValue,
  BLANK_OVERWRITE_GUARDED_FIELDS,
  containsUnsupportedSealedClaim,
  detectPlaceholderInCopyWhenCertExists,
  evaluateDescriptionDowngrade,
  checkCategoryFamilyMismatch,
  isPullPendingReviewRequired,
  isPlaceholderGenreValue
} from '../../src/utils/aiGuardrails.js';
import {
  CONDITION_DESCRIPTION_TREATMENT,
  buildCanonicalComparison,
  describeSynthesizedAspects
} from '../../src/utils/canonicalFieldModel.js';

export const OFFER_READ_ONLY_FIELDS = ['offerId', 'sku', 'marketplaceId', 'format', 'status', 'listing'];
export const INVENTORY_DESCRIPTION_MAX_CHARS = EBAY_FIELD_LIMITS.inventoryDescription;
export const CONDITION_DESCRIPTION_MAX_CHARS = EBAY_FIELD_LIMITS.conditionDescription;
export const OFFER_DESCRIPTION_MAX_CHARS = EBAY_FIELD_LIMITS.offerListingDescription;
const MAX_ASPECT_VALUES_PER_NAME = 10;

async function loadCondDescNonPersistenceContext(db, userId, itemId, providedSnapshotRow = null, providedAudit = null) {
  let snapshotRow = providedSnapshotRow;
  let verifiedAudit = providedAudit;
  if (!db || !userId || !itemId) {
    return { nonPersistentMeta: null, dismissedMeta: null, verifiedAudit };
  }
  if (!snapshotRow) {
    try {
      snapshotRow = await db.prepare(
        'SELECT outpost_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
      ).bind(userId, itemId).first();
    } catch (e) {
      if (!/no such table/i.test(String(e?.message || ''))) snapshotRow = null;
    }
  }
  let nonPersistentMeta = null;
  let dismissedMeta = null;
  if (snapshotRow?.outpost_snapshot_json) {
    try {
      const ob = JSON.parse(snapshotRow.outpost_snapshot_json);
      if (ob?._non_persistent_fields?.condition_description) {
        nonPersistentMeta = ob._non_persistent_fields.condition_description;
      }
      if (ob?._dismissed_fields?.condition_description) {
        dismissedMeta = ob._dismissed_fields.condition_description;
      }
    } catch (_) {}
  }
  if (!verifiedAudit && !nonPersistentMeta && !dismissedMeta) {
    try {
      const aud = await db.prepare(`
        SELECT ebay_error_json
        FROM sync_audit
        WHERE user_id = ? AND item_id = ?
          AND ebay_error_json LIKE '%EBAY_WRITE_NOT_PERSISTED%'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 5
      `).bind(userId, itemId).all();
      for (const r of (aud?.results || [])) {
        try {
          const parsed = JSON.parse(r.ebay_error_json || '{}');
          const hit = (parsed.unpersisted_fields || []).find(f => f?.field === 'condition_description');
          if (hit) {
            verifiedAudit = { proposed_value: hit.proposed ?? '', read_back_value: hit.read_back ?? '' };
            break;
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  return { nonPersistentMeta, dismissedMeta, verifiedAudit };
}

function extractOfferMetadata(liveOffer, liveInventory = null) {
  const sellOfferDescPresent = typeof liveOffer?.listingDescription === 'string' && liveOffer.listingDescription.trim().length > 0;
  const sellInvDescPresent = typeof liveInventory?.product?.description === 'string' && liveInventory.product.description.trim().length > 0;
  const descPresent = sellOfferDescPresent || sellInvDescPresent;
  if (!liveOffer || typeof liveOffer !== 'object') {
    return {
      best_offer_enabled: null,
      auto_accept_price: null,
      auto_decline_price: null,
      fulfillment_policy_id: null,
      return_policy_id: null,
      payment_policy_id: null,
      policies_present: false,
      listing_description_present: sellInvDescPresent,
      managed_status: 'unmanaged'
    };
  }
  const bo = liveOffer?.listingPolicies?.bestOfferTerms || {};
  const policies = liveOffer?.listingPolicies || {};
  const fp = policies.fulfillmentPolicyId ? String(policies.fulfillmentPolicyId) : null;
  const rp = policies.returnPolicyId ? String(policies.returnPolicyId) : null;
  const pp = policies.paymentPolicyId ? String(policies.paymentPolicyId) : null;
  const parseOptNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(typeof v === 'object' ? v.value : v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    best_offer_enabled: typeof bo.bestOfferEnabled === 'boolean' ? bo.bestOfferEnabled : null,
    auto_accept_price: parseOptNum(bo.autoAcceptPrice),
    auto_decline_price: parseOptNum(bo.autoDeclinePrice),
    fulfillment_policy_id: fp,
    return_policy_id: rp,
    payment_policy_id: pp,
    policies_present: Boolean(fp && rp && pp),
    listing_description_present: descPresent,
    managed_status: liveOffer.offerId ? (descPresent ? 'managed' : 'partial_detached') : 'unmanaged'
  };
}

async function computePreviewSyncMetadata({ db, userId, item, outpostState, ebayState, liveOffer, liveInventory = null, snapshotRow = null }) {
  const ebay_offer_metadata = extractOfferMetadata(liveOffer, liveInventory);
  let row = snapshotRow;
  if (!row && db && userId && item?.id) {
    try {
      row = await db.prepare(
        'SELECT * FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?'
      ).bind(userId, item.id).first();
    } catch (e) {
      if (!/no such table/i.test(String(e?.message || ''))) row = null;
    }
  }
  let baseline_present = false;
  const field_sync_status = {};
  if (row) {
    try {
      const threeWay = await compareThreeWay(row, item, outpostState, ebayState);
      if (threeWay.outcome !== 'baseline_missing') {
        baseline_present = true;
        for (const tf of (threeWay.fields || [])) {
          if (tf.outcome === 'pull_available') field_sync_status[tf.field] = 'ebay_newer';
          else if (tf.outcome === 'push_available') field_sync_status[tf.field] = 'outpost_newer';
          else if (tf.outcome === 'conflict') field_sync_status[tf.field] = 'differs';
          else field_sync_status[tf.field] = 'in_sync';
        }
      }
    } catch (_) {
      baseline_present = false;
    }
  }
  return { field_sync_status, baseline_present, ebay_offer_metadata, snapshotRow: row };
}

function resolveFieldSyncStatusEntry(field, isChanged, fieldSyncStatusMap, baselinePresent) {
  if (baselinePresent && fieldSyncStatusMap && Object.prototype.hasOwnProperty.call(fieldSyncStatusMap, field)) {
    return fieldSyncStatusMap[field];
  }
  return isChanged ? 'differs' : 'in_sync';
}

export const PULL_ALLOWED_DIRECT_FIELDS = new Set([
  'listing_status',
  'quantity',
  'ebay_offer_id',
  'ebay_listing_id',
  'ebay_inventory_sku',
  'ebay_promoted_rate',
  'boost_pct',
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
]);

export function parseAttributesObject(raw) {
  if (raw == null || raw === '') return { ok: true, value: {} };
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return { ok: false, value: {} };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, value: {} };
  }
  return { ok: true, value: parsed };
}

export function canonicalAspectsJson(aspects) {
  const source = aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {};
  const sorted = {};
  for (const key of Object.keys(source).sort()) sorted[key] = source[key];
  return JSON.stringify(sorted);
}

export function normalizeRequestedAspects(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const normalized = {};
  const sortedKeys = Object.keys(raw).sort((a, b) => a.trim().localeCompare(b.trim()));
  for (const rawName of sortedKeys) {
    const rawValue = raw[rawName];
    const name = String(rawName || '').trim();
    if (!name) return null;
    let values = null;
    if (typeof rawValue === 'string') {
      const value = rawValue.trim();
      if (!value) return null;
      values = [value];
    } else if (Array.isArray(rawValue)) {
      if (rawValue.length === 0) return null;
      values = [];
      for (const entry of rawValue) {
        if (typeof entry !== 'string') return null;
        const value = entry.trim();
        if (!value) return null;
        if (!values.includes(value)) values.push(value);
      }
      if (values.length === 0) return null;
    } else {
      return null;
    }
    normalized[name] = values.slice(0, MAX_ASPECT_VALUES_PER_NAME);
  }
  return normalized;
}

/**
 * Returns a deterministic aspects map for hashing: trimmed sorted keys and
 * deduplicated, trimmed, sorted string value arrays (preserving exact case).
 */
export function normalizeAspectsMapForHash(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const sortedKeys = Object.keys(raw).sort((a, b) => a.trim().localeCompare(b.trim()));
  for (const rawName of sortedKeys) {
    const name = String(rawName || '').trim();
    if (!name) continue;
    const rawList = Array.isArray(raw[rawName]) ? raw[rawName] : [raw[rawName]];
    const seen = new Set();
    for (const entry of rawList) {
      if (entry === null || entry === undefined) continue;
      const clean = String(entry).trim();
      if (clean) seen.add(clean);
    }
    const vals = Array.from(seen).sort((a, b) => a.localeCompare(b));
    if (vals.length > 0) out[name] = vals;
  }
  return out;
}

/**
 * Builds a deterministic representation of a push patch for SHA-256 hashing.
 * Avoids mutating HTML encoding or re-deriving volatile fields.
 */
export function normalizePatchForHash(patch = {}) {
  const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const out = {};
  if (src.title !== undefined) {
    out.title = String(src.title).trim();
  }
  if (src.subtitle !== undefined) {
    out.subtitle = String(src.subtitle == null ? '' : src.subtitle).trim();
  }
  if (src.description !== undefined) {
    out.description = String(src.description);
  }
  if (src.condition !== undefined) {
    out.condition = String(src.condition).trim();
  }
  if (src.condition_description !== undefined) {
    out.condition_description = String(src.condition_description).trim();
  }
  if (Array.isArray(src.description_replace)) {
    out.description_replace = src.description_replace.map(p => ({
      find: String(p.find),
      replace: String(p.replace)
    }));
  }
  if (src.aspects !== undefined) {
    out.aspects = normalizeAspectsMapForHash(src.aspects);
  }
  if (src.current_list_price !== undefined) {
    const pNum = Number(src.current_list_price);
    out.current_list_price = Number.isFinite(pNum) ? Number(pNum.toFixed(2)) : null;
  }
  if (src.quantity !== undefined) {
    out.quantity = Number(src.quantity);
  }
  if (Array.isArray(src.image_urls)) {
    out.image_urls = Array.from(new Set(
      src.image_urls.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)
    ));
  }
  return out;
}

/**
 * Extracts and validates a canonical push patch from a sync-preview or sync-apply request body.
 * Accepts canonical names and aliases: title/ebay_title, description/ebay_description,
 * aspects/ebay_aspects, current_list_price/price.
 */
export function extractPushPatchFromBody(body = {}) {
  const safeBody = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const patchSource = safeBody.patch && typeof safeBody.patch === 'object' && !Array.isArray(safeBody.patch)
    ? safeBody.patch
    : safeBody;

  const hasBodyDesc = safeBody.description !== undefined || safeBody.ebay_description !== undefined || safeBody.description_html !== undefined;
  const hasSourceDesc = patchSource.description !== undefined || patchSource.ebay_description !== undefined || patchSource.description_html !== undefined;
  const hasDescReplace = safeBody.description_replace !== undefined || patchSource.description_replace !== undefined;
  if ((hasBodyDesc || hasSourceDesc) && hasDescReplace) {
    return { ok: false, error: 'Provide either description or description_replace, not both.' };
  }

  const patch = {};

  // title / ebay_title
  if (patchSource.title !== undefined || patchSource.ebay_title !== undefined) {
    if (patchSource.title !== undefined && patchSource.ebay_title !== undefined) {
      if (String(patchSource.title || '').trim() !== String(patchSource.ebay_title || '').trim()) {
        return { ok: false, error: 'Conflicting values provided for title and ebay_title.' };
      }
    }
    const rawTitle = patchSource.title !== undefined ? patchSource.title : patchSource.ebay_title;
    const t = String(rawTitle || '').trim();
    if (!t || t.length > EBAY_FIELD_LIMITS.title) return { ok: false, error: `title must be 1-${EBAY_FIELD_LIMITS.title} characters` };
    patch.title = t;
  }

  // subtitle / ebay_subtitle (optional, max 55 chars; may incur eBay upgrade fee)
  if (patchSource.subtitle !== undefined || patchSource.ebay_subtitle !== undefined) {
    const rawSub = patchSource.subtitle !== undefined ? patchSource.subtitle : patchSource.ebay_subtitle;
    if (rawSub !== null && typeof rawSub !== 'string') {
      return { ok: false, error: 'subtitle must be a string' };
    }
    const subVal = rawSub == null ? '' : rawSub.trim();
    if (subVal.length > EBAY_FIELD_LIMITS.subtitle) {
      return { ok: false, error: `subtitle must be at most ${EBAY_FIELD_LIMITS.subtitle} characters` };
    }
    patch.subtitle = subVal;
  }

  // description / ebay_description / description_html
  if (patchSource.description !== undefined || patchSource.ebay_description !== undefined || patchSource.description_html !== undefined) {
    const descCandidates = [
      ['description', patchSource.description],
      ['ebay_description', patchSource.ebay_description],
      ['description_html', patchSource.description_html]
    ].filter(([, val]) => val !== undefined);
    for (const [, val] of descCandidates) {
      if (typeof val !== 'string') return { ok: false, error: 'description must be a string' };
    }
    const firstDesc = descCandidates[0][1];
    for (let i = 1; i < descCandidates.length; i++) {
      if (descCandidates[i][1] !== firstDesc) {
        return { ok: false, error: `Conflicting values provided for ${descCandidates[0][0]} and ${descCandidates[i][0]}.` };
      }
    }
    patch.description = firstDesc;
  }

  // condition / ebay_condition
  if (patchSource.condition !== undefined || patchSource.ebay_condition !== undefined) {
    const rawCondition = patchSource.condition !== undefined
      ? patchSource.condition
      : patchSource.ebay_condition;
    if (rawCondition !== null && typeof rawCondition !== 'string') {
      return { ok: false, error: 'condition must be a string' };
    }
    const condVal = rawCondition == null ? '' : rawCondition.trim();
    if (!condVal) return { ok: false, error: 'condition must not be empty' };
    patch.condition = condVal;
  }

  // condition_description / ebay_condition_description
  if (patchSource.condition_description !== undefined || patchSource.ebay_condition_description !== undefined) {
    const rawCondDesc = patchSource.condition_description !== undefined
      ? patchSource.condition_description
      : patchSource.ebay_condition_description;
    if (rawCondDesc !== null && typeof rawCondDesc !== 'string') {
      return { ok: false, error: 'condition_description must be a string' };
    }
    patch.condition_description = rawCondDesc == null ? '' : rawCondDesc.trim();
  }

  // description_replace
  if (patchSource.description_replace !== undefined) {
    if (!Array.isArray(patchSource.description_replace)) {
      return { ok: false, error: 'description_replace must be an array of { find, replace } pairs' };
    }
    for (let i = 0; i < patchSource.description_replace.length; i++) {
      const pair = patchSource.description_replace[i];
      if (!pair || typeof pair !== 'object' || typeof pair.find !== 'string' || !pair.find || typeof pair.replace !== 'string') {
        return { ok: false, error: `description_replace[${i}] must have a non-empty string find and a string replace` };
      }
    }
    patch.description_replace = patchSource.description_replace.map(p => ({ find: p.find, replace: p.replace }));
  }

  // aspects / ebay_aspects
  if (patchSource.aspects !== undefined || patchSource.ebay_aspects !== undefined) {
    let normCanon = null;
    let normAlias = null;
    if (patchSource.aspects !== undefined) {
      normCanon = normalizeRequestedAspects(patchSource.aspects);
      if (!normCanon) return { ok: false, error: 'aspects must be an object of aspect name to string or string[] values' };
    }
    if (patchSource.ebay_aspects !== undefined) {
      normAlias = normalizeRequestedAspects(patchSource.ebay_aspects);
      if (!normAlias) return { ok: false, error: 'aspects must be an object of aspect name to string or string[] values' };
    }
    if (normCanon && normAlias) {
      if (canonicalizeJson(normalizeAspectsMapForHash(normCanon)) !== canonicalizeJson(normalizeAspectsMapForHash(normAlias))) {
        return { ok: false, error: 'Conflicting values provided for aspects and ebay_aspects.' };
      }
    }
    patch.aspects = normCanon || normAlias;
  }

  // current_list_price / price
  if (patchSource.current_list_price !== undefined || patchSource.price !== undefined) {
    const rawPrice = patchSource.current_list_price !== undefined ? patchSource.current_list_price : patchSource.price;
    const pVal = Number(rawPrice);
    if (!Number.isFinite(pVal) || pVal <= 0) return { ok: false, error: 'price must be greater than 0' };
    if (patchSource.current_list_price !== undefined && patchSource.price !== undefined) {
      const pAlt = Number(patchSource.price);
      if (!Number.isFinite(pAlt) || Number(pVal.toFixed(2)) !== Number(pAlt.toFixed(2))) {
        return { ok: false, error: 'Conflicting values provided for current_list_price and price.' };
      }
    }
    patch.current_list_price = pVal;
  }

  // quantity
  if (patchSource.quantity !== undefined) {
    const qVal = Number(patchSource.quantity);
    if (!Number.isInteger(qVal) || qVal < 0) return { ok: false, error: 'quantity must be a non-negative integer' };
    patch.quantity = qVal;
  }

  // image_urls
  if (patchSource.image_urls !== undefined) {
    if (!Array.isArray(patchSource.image_urls)) return { ok: false, error: 'image_urls must be an array of URLs' };
    patch.image_urls = Array.from(new Set(
      patchSource.image_urls.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)
    ));
  }

  return { ok: true, patch };
}

/**
 * Resolves the canonical push patch from explicit patch values and/or the Outpost item state.
 * Shared by buildPushPreview and sync-apply so both compute the exact same payload hash.
 */
export function resolveCanonicalPushPatch({ selectedFields = null, explicitPatch = {}, outpostState = {} }) {
  const safePatch = explicitPatch && typeof explicitPatch === 'object' && !Array.isArray(explicitPatch)
    ? explicitPatch
    : {};
  const canonicalSelected = canonicalizeSelectedFields(selectedFields);
  const out = {};

  const assignFromOutpost = (field) => {
    if (field === 'title') {
      const t = String(outpostState.title || '').trim();
      if (t) out.title = t;
    } else if (field === 'subtitle') {
      out.subtitle = String(outpostState.subtitle || '').trim();
    } else if (field === 'description') {
      const d = outpostState.description != null ? String(outpostState.description) : '';
      if (d.trim().length > 0) out.description = d;
    } else if (field === 'condition') {
      const c = outpostState.condition != null ? String(outpostState.condition).trim() : '';
      if (c.length > 0) out.condition = c;
    } else if (field === 'condition_description') {
      const cd = outpostState.condition_description != null ? String(outpostState.condition_description).trim() : '';
      if (cd.length > 0) out.condition_description = cd;
    } else if (field === 'aspects') {
      const asp = sanitizeImplicitAspectsPatch(outpostState.aspects);
      if (asp) out.aspects = asp;
    } else if (field === 'current_list_price') {
      const p = Number(outpostState.current_list_price);
      if (Number.isFinite(p) && p > 0) out.current_list_price = p;
    } else if (field === 'quantity') {
      const q = Number(outpostState.quantity);
      if (Number.isInteger(q) && q >= 0) out.quantity = q;
    } else if (field === 'image_urls') {
      if (Array.isArray(outpostState.image_urls) && outpostState.image_urls.length > 0) {
        out.image_urls = Array.from(new Set(
          outpostState.image_urls.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)
        ));
      }
    }
  };

  const finalize = (obj) => {
    if (obj.aspects !== undefined) {
      const cleaned = stripPlaceholderBrandFromAspects(obj.aspects).aspects;
      if (Object.keys(cleaned).length > 0) obj.aspects = cleaned;
      else delete obj.aspects;
    }
    return obj;
  };

  if (canonicalSelected !== null && canonicalSelected.length > 0) {
    for (const field of canonicalSelected) {
      if (field === 'description' && safePatch.description_replace !== undefined) {
        out.description_replace = safePatch.description_replace;
      } else if (safePatch[field] !== undefined) {
        out[field] = safePatch[field];
      } else {
        assignFromOutpost(field);
      }
    }
    return finalize(out);
  }

  if (Object.keys(safePatch).length > 0) {
    for (const [k, v] of Object.entries(safePatch)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return finalize(out);
}

export function mergeAspects(liveAspects, requestedAspects) {
  const safeLive = liveAspects && typeof liveAspects === 'object' && !Array.isArray(liveAspects) ? liveAspects : {};
  const mergedAspects = { ...safeLive };
  const liveKeyByAlias = new Map();
  for (const k of Object.keys(safeLive)) {
    const alias = normalizeAspectKeyAlias(k);
    if (alias && !liveKeyByAlias.has(alias)) liveKeyByAlias.set(alias, k);
  }
  const added = [];
  const updated = [];
  let unchanged = 0;
  const touchedLiveKeys = new Set();

  for (const [reqKey, reqVal] of Object.entries(requestedAspects || {})) {
    const cleanKey = String(reqKey || '').trim();
    if (!cleanKey) continue;
    const rawList = Array.isArray(reqVal) ? reqVal : [reqVal];
    const cleanList = [];
    for (const entry of rawList) {
      if (entry === null || entry === undefined) continue;
      const clean = String(entry).replace(/\s+/g, ' ').trim();
      if (clean && !cleanList.includes(clean)) cleanList.push(clean);
    }
    if (cleanList.length === 0) continue;

    const alias = normalizeAspectKeyAlias(cleanKey);
    const existingKey = alias ? liveKeyByAlias.get(alias) : undefined;
    if (existingKey) {
      touchedLiveKeys.add(existingKey);
      const isSame = !snapshotValuesDiffer(
        'aspects',
        { [existingKey]: safeLive[existingKey] },
        { [existingKey]: cleanList }
      );
      if (isSame) {
        unchanged += 1;
      } else {
        mergedAspects[existingKey] = cleanList;
        updated.push(existingKey);
      }
    } else {
      mergedAspects[cleanKey] = cleanList;
      liveKeyByAlias.set(alias || cleanKey.toLowerCase(), cleanKey);
      added.push(cleanKey);
    }
  }
  for (const k of Object.keys(safeLive)) {
    if (!touchedLiveKeys.has(k)) unchanged += 1;
  }
  return { mergedAspects, added, updated, unchanged };
}

export function applyDescriptionReplace(liveDescription, pairs) {
  let working = String(liveDescription || '');
  const matches = [];
  const warnings = [];
  for (const pair of pairs) {
    const count = working.split(pair.find).length - 1;
    matches.push({ find: pair.find, replace: pair.replace, matches: count });
    if (count > 0) {
      working = working.split(pair.find).join(pair.replace);
    } else {
      warnings.push({
        code: 'DESCRIPTION_REPLACE_NO_MATCH',
        find: pair.find,
        replace: pair.replace,
        message: `No occurrences of "${pair.find}" found in the live description`
      });
    }
  }
  return { nextDescription: working, matches, warnings };
}

/**
 * Normalizes an Outpost item row + parsed attributes into the comparable canonical snapshot.
 */
export function buildOutpostComparableState(item, attrs = {}) {
  const attrImgs = Array.isArray(attrs.image_urls)
    ? attrs.image_urls.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)
    : [];
  const rawImgs = attrImgs.length > 0
    ? attrImgs
    : (item.image_url ? [item.image_url] : (attrs.ebay_image_url ? [attrs.ebay_image_url] : []));
  const imageUrls = Array.from(new Set(rawImgs.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)));
  const aspects = resolveOutpostComparableAspects(item, attrs);
  return {
    // Internal item_name is NOT the eBay title: linked items compare strictly against attributes.ebay_title
    // (seeded from live eBay title at baseline establishment). Unlisted items fall back to item_name.
    title: String(attrs.ebay_title || '').trim() || (item.ebay_listing_id ? '' : String(item.item_name || '').trim()),
    subtitle: String(attrs.ebay_subtitle || '').trim(),
    description: stripPlaceholderBrandFromDescription(
      attrs.ebay_description != null ? String(attrs.ebay_description) : '',
      resolveEffectiveItemBrand(item, attrs)
    ).cleaned,
    condition_description: String(item.condition_notes || attrs.condition_subheader || '').trim(),
    aspects,
    category_id: String(attrs.category_id || '').trim() || null,
    condition: String(item.item_condition || attrs.condition || '').trim() || null,
    cert_number: String(item.cert_number || '').trim() || null,
    authenticator: String(item.authenticator || '').trim() || null,
    athlete_person: String(item.athlete_person || '').trim() || null,
    sport_genre: String(item.sport_genre || '').trim() || null,
    size: String(attrs.size || '').trim() || null,
    current_list_price: item.current_list_price != null && item.current_list_price !== '' ? Number(item.current_list_price) : null,
    buyer_shipping_cost: item.buyer_shipping_cost != null ? Number(item.buyer_shipping_cost) : 0,
    image_urls: imageUrls,
    status: String(item.status || '').trim() || null,
    listing_status: String(item.listing_status || '').trim() || null,
    quantity: item.quantity != null ? Number(item.quantity) : 1,
    quantity_sold: 0,
    ebay_offer_id: String(item.ebay_offer_id || '').trim() || null,
    ebay_listing_id: String(item.ebay_listing_id || '').trim() || null,
    ebay_inventory_sku: String(item.ebay_inventory_sku || '').trim() || null,
    ebay_promoted_rate: item.ebay_promoted_rate != null ? Number(item.ebay_promoted_rate) : 0,
    boost_pct: item.boost_pct != null ? Number(item.boost_pct) : 0,
    // Outpost-only fields (never overwritten by pull; included only for visibility/protection notice)
    unit_price: item.unit_price != null ? Number(item.unit_price) : null,
    true_total_cost: item.true_total_cost != null ? Number(item.true_total_cost) : null,
    addon_cost: item.addon_cost != null ? Number(item.addon_cost) : 0,
    floor_price: item.floor_price != null ? Number(item.floor_price) : null,
    min_sell_price: item.min_sell_price != null ? Number(item.min_sell_price) : null,
    target_margin_pct: item.target_margin_pct != null ? Number(item.target_margin_pct) : null,
    target_net: attrs.target_net != null ? Number(attrs.target_net) : null,
    est_shipping_cost: item.est_shipping_cost != null ? Number(item.est_shipping_cost) : null,
    storage_location: item.storage_location || null,
    notes: item.notes || null,
    condition_notes: item.condition_notes || null,
    cert_verified: Boolean(item.cert_verified)
  };
}

/**
 * Extracts first value from an eBay aspects map matching any of the candidate keys.
 */
function pickAspect(aspects, keys = []) {
  if (!aspects || typeof aspects !== 'object') return null;
  const lower = {};
  for (const [k, v] of Object.entries(aspects)) {
    lower[k.toLowerCase().trim()] = Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
  }
  for (const k of keys) {
    const hit = lower[k.toLowerCase().trim()];
    if (hit) return hit;
  }
  return null;
}

/**
 * Aspect names that always resolve to the cert_number field, beyond the alias table in
 * ebayAspects.js. Used for reads (case-insensitive) and for push write locks.
 */
const CERT_ASPECT_FALLBACK_KEYS = Object.freeze(['certification number', 'certificate number', 'cert number', 'cert #']);

/**
 * Resolves an aspect value by Outpost item field using the ebayAspects alias table, so any
 * casing or alias variant of the field name resolves. Falls back to explicit key names.
 */
function pickAspectByField(aspects, field, fallbackKeys = []) {
  if (!aspects || typeof aspects !== 'object') return null;
  for (const [k, v] of Object.entries(aspects)) {
    if (resolveAspectFieldForName(k) !== field) continue;
    const val = Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
    if (val) return val;
  }
  return fallbackKeys.length > 0 ? pickAspect(aspects, fallbackKeys) : null;
}

/** True when an aspect key names the cert number, in any casing or alias form. */
function isCertAspectName(name) {
  const low = String(name || '').trim().toLowerCase();
  if (!low) return false;
  if (CERT_ASPECT_FALLBACK_KEYS.includes(low)) return true;
  return resolveAspectFieldForName(low) === 'cert_number';
}

/**
 * Normalizes live Sell Inventory Item + Offer into the canonical comparable snapshot.
 */
export function buildEbayComparableState(liveInventory, liveOffer, fallbackListing = null, options = {}) {
  const product = liveInventory?.product && typeof liveInventory.product === 'object' ? liveInventory.product : {};
  const aspects = product.aspects && typeof product.aspects === 'object' && !Array.isArray(product.aspects)
    ? product.aspects
    : {};
  const rawOfferPrice = liveOffer?.pricingSummary?.price?.value;
  const price = rawOfferPrice != null && rawOfferPrice !== ''
    ? Number(rawOfferPrice)
    : (fallbackListing?.price != null ? Number(fallbackListing.price) : null);

  const availQty = liveOffer?.availableQuantity != null
    ? Number(liveOffer.availableQuantity)
    : (liveInventory?.availability?.shipToLocationAvailability?.quantity != null
      ? Number(liveInventory.availability.shipToLocationAvailability.quantity)
      : (fallbackListing?.quantity != null ? Number(fallbackListing.quantity) : null));

  const qtySold = Number(liveOffer?.listing?.soldQuantity ?? fallbackListing?.quantity_sold ?? 0) || 0;
  const rawOfferStatus = String(liveOffer?.status || '').toUpperCase();
  const rawListingStatus = String(liveOffer?.listing?.listingStatus || fallbackListing?.status || '').toUpperCase();
  let listingStatus = null;
  if (rawListingStatus === 'ACTIVE' || (!rawListingStatus && rawOfferStatus === 'PUBLISHED')) {
    listingStatus = 'Active';
  } else if (rawListingStatus === 'ENDED' || rawListingStatus === 'COMPLETED' || rawListingStatus === 'UNSOLD') {
    listingStatus = 'Ended';
  } else if (rawListingStatus === 'OUT_OF_STOCK') {
    listingStatus = 'Out of Stock';
  } else if (rawOfferStatus) {
    listingStatus = rawOfferStatus === 'UNPUBLISHED' ? 'Draft' : rawOfferStatus;
  } else if (fallbackListing?.status) {
    listingStatus = String(fallbackListing.status);
  }

  const rawImgs = Array.isArray(product.imageUrls) && product.imageUrls.length > 0
    ? product.imageUrls
    : (fallbackListing?.image_url ? [fallbackListing.image_url] : []);
  const imageUrls = Array.from(new Set(rawImgs.map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)));

  const buyerShipping = fallbackListing?.buyer_shipping_cost != null
    ? Number(fallbackListing.buyer_shipping_cost)
    : null;

  const promotedRate = fallbackListing?.promoted_rate != null
    ? Number(fallbackListing.promoted_rate)
    : null;

  const sellOfferDesc = typeof liveOffer?.listingDescription === 'string' && liveOffer.listingDescription.trim()
    ? liveOffer.listingDescription
    : null;
  const sellInvDesc = typeof product?.description === 'string' && product.description.trim()
    ? product.description
    : null;
  const browseDesc = typeof options?.browseLiveDescription === 'string' && options.browseLiveDescription.trim()
    ? options.browseLiveDescription
    : null;
  const hasAnyListing = Boolean(liveOffer || liveInventory || fallbackListing?.listing_id || options?.listingId);
  let description = '';
  let descriptionSource = 'none';
  let descriptionOmitted = false;
  if (sellOfferDesc) {
    description = sellOfferDesc;
    descriptionSource = 'sell_offer';
  } else if (sellInvDesc) {
    description = sellInvDesc;
    descriptionSource = 'sell_inventory';
  } else if (browseDesc) {
    description = browseDesc;
    descriptionSource = 'browse_live';
    descriptionOmitted = true;
  } else if (hasAnyListing) {
    description = '';
    descriptionSource = 'omitted_by_ebay_api';
    descriptionOmitted = true;
  }
  const policies = liveOffer?.listingPolicies && typeof liveOffer.listingPolicies === 'object' ? liveOffer.listingPolicies : {};
  const policiesPresent = Boolean(policies.fulfillmentPolicyId && policies.paymentPolicyId && policies.returnPolicyId);
  const managedStatus = !liveOffer?.offerId
    ? 'unmanaged'
    : ((sellOfferDesc || sellInvDesc) ? 'managed' : 'partial_detached');

  const fetchSource = liveInventory && liveOffer
    ? 'sell_inventory_item_and_offer'
    : (liveOffer
      ? 'sell_inventory_offer_only'
      : (liveInventory ? 'sell_inventory_item_only' : 'active_listing_fallback'));
  const fetchedAt = new Date().toISOString().replace(/\.000Z$/, 'Z');

  return {
    title: String(product.title || fallbackListing?.title || '').trim(),
    subtitle: String(product.subtitle || fallbackListing?.subtitle || '').trim(),
    description,
    condition_description: String(liveInventory?.conditionDescription || '').trim(),
    aspects,
    category_id: String(liveOffer?.categoryId || fallbackListing?.category_id || '').trim() || null,
    condition: String((liveInventory ? liveInventory.condition : fallbackListing?.condition) || '').trim() || null,
    cert_number: pickAspectByField(aspects, 'cert_number', CERT_ASPECT_FALLBACK_KEYS),
    authenticator: pickAspect(aspects, ['Autograph Authentication', 'Authentication', 'Authenticator', 'Professional Grader']),
    athlete_person: pickAspect(aspects, ['Player/Athlete', 'Player', 'Athlete', 'Signer', 'Autographed By']),
    sport_genre: pickAspect(aspects, ['Sport', 'Genre']),
    size: pickAspect(aspects, ['Size', 'US Size', 'Jersey Size']),
    current_list_price: Number.isFinite(price) ? price : null,
    buyer_shipping_cost: Number.isFinite(buyerShipping) ? buyerShipping : null,
    image_urls: imageUrls,
    listing_status: listingStatus,
    raw_listing_status: rawListingStatus || rawOfferStatus || null,
    quantity: Number.isFinite(availQty) ? availQty : null,
    quantity_sold: qtySold,
    ebay_offer_id: liveOffer?.offerId ? String(liveOffer.offerId) : null,
    ebay_listing_id: liveOffer?.listing?.listingId
      ? String(liveOffer.listing.listingId)
      : (fallbackListing?.listing_id ? String(fallbackListing.listing_id) : null),
    ebay_inventory_sku: liveInventory?.sku
      ? String(liveInventory.sku)
      : (liveOffer?.sku ? String(liveOffer.sku) : (fallbackListing?.sku ? String(fallbackListing.sku) : null)),
    ebay_promoted_rate: Number.isFinite(promotedRate) ? promotedRate : null,
    boost_pct: Number.isFinite(promotedRate) ? Number((promotedRate / 100).toFixed(4)) : null,
    _description_source: descriptionSource,
    _description_omitted: descriptionOmitted,
    _managed_status: managedStatus,
    _policies_present: policiesPresent,
    _fetch_meta: {
      fetch_source: fetchSource,
      fetched_at: fetchedAt,
      has_inventory: Boolean(liveInventory),
      has_offer: Boolean(liveOffer),
      listing_description_present: Boolean(sellOfferDesc || sellInvDesc),
      listing_description_source: descriptionSource,
      policies_present: policiesPresent,
      managed_status: managedStatus
    }
  };
}

/**
 * Fetches live Sell Inventory item + matching offer from eBay (GET only).
 * Propagates transient/limit errors (429, 503, 504, timeout, subrequest cap) loudly
 * so callers never silently degrade a real error into a stripped fallback snapshot.
 */
export async function fetchLiveEbayState(env, accessToken, item) {
  const listingId = String(item.ebay_listing_id || '').trim();
  const skuCandidates = Array.from(new Set([
    String(item.ebay_inventory_sku || '').trim(),
    String(item.sku || '').trim()
  ].filter(Boolean)));

  let liveInventory = null;
  let liveOffer = null;
  let matchedSku = skuCandidates[0] || null;
  let liveOffers = [];

  for (const sku of skuCandidates) {
    try {
      const offers = await getInventoryOffersBySku(env, accessToken, sku);
      const list = Array.isArray(offers) ? offers : [];
      const found = (item.ebay_offer_id && list.find(o => String(o?.offerId) === String(item.ebay_offer_id)))
        || (listingId && list.find(o => String(o?.listing?.listingId || '') === listingId))
        || null;
      if (found) {
        liveOffer = found;
        liveOffers = list;
        matchedSku = String(found.sku || sku).trim();
        break;
      }
      if (list.length > 0 && liveOffers.length === 0) liveOffers = list;
    } catch (e) {
      if (e?.statusCode === 404) continue;
      throw e;
    }
  }

  if (matchedSku) {
    try {
      liveInventory = await getInventoryItemBySku(env, accessToken, matchedSku);
    } catch (e) {
      if (e?.statusCode !== 404) throw e;
    }
  }

  return {
    liveInventory,
    liveOffer,
    liveOffers,
    matchedSku,
    fetchSource: liveInventory && liveOffer
      ? 'sell_inventory_item_and_offer'
      : (liveOffer ? 'sell_inventory_offer_only' : (liveInventory ? 'sell_inventory_item_only' : 'not_found')),
    fetchedAt: new Date().toISOString().replace(/\.000Z$/, 'Z')
  };
}

/**
 * Computes hashes of both comparable sides for stale-preview detection.
 */
export async function computeSideHashes(outpostState, ebayState) {
  const normPrice = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(Number(v).toFixed(2)) : null);
  const outpostComparable = {
    title: outpostState.title,
    description: String(outpostState.description ?? ''),
    condition_description: String(outpostState.condition_description ?? ''),
    aspects: normalizeAspectsMapForHash(outpostState.aspects),
    category_id: outpostState.category_id,
    condition: outpostState.condition,
    cert_number: outpostState.cert_number,
    authenticator: outpostState.authenticator,
    athlete_person: outpostState.athlete_person,
    sport_genre: outpostState.sport_genre,
    size: outpostState.size,
    current_list_price: normPrice(outpostState.current_list_price),
    buyer_shipping_cost: normPrice(outpostState.buyer_shipping_cost),
    image_urls: outpostState.image_urls,
    status: outpostState.status,
    listing_status: outpostState.listing_status,
    quantity: outpostState.quantity,
    ebay_offer_id: outpostState.ebay_offer_id,
    ebay_listing_id: outpostState.ebay_listing_id,
    ebay_inventory_sku: outpostState.ebay_inventory_sku,
    ebay_promoted_rate: outpostState.ebay_promoted_rate,
    notes: outpostState.notes,
    storage_location: outpostState.storage_location,
    min_sell_price: outpostState.min_sell_price
  };
  const ebayComparable = {
    title: ebayState.title,
    description: String(ebayState.description ?? ''),
    condition_description: String(ebayState.condition_description ?? ''),
    aspects: normalizeAspectsMapForHash(ebayState.aspects),
    category_id: ebayState.category_id,
    condition: ebayState.condition,
    cert_number: ebayState.cert_number,
    authenticator: ebayState.authenticator,
    athlete_person: ebayState.athlete_person,
    sport_genre: ebayState.sport_genre,
    size: ebayState.size,
    current_list_price: normPrice(ebayState.current_list_price),
    buyer_shipping_cost: normPrice(ebayState.buyer_shipping_cost),
    image_urls: ebayState.image_urls,
    listing_status: ebayState.listing_status,
    raw_listing_status: ebayState.raw_listing_status,
    quantity: ebayState.quantity,
    quantity_sold: ebayState.quantity_sold,
    ebay_offer_id: ebayState.ebay_offer_id,
    ebay_listing_id: ebayState.ebay_listing_id,
    ebay_inventory_sku: ebayState.ebay_inventory_sku,
    ebay_promoted_rate: ebayState.ebay_promoted_rate
  };
  const [outpostHash, ebayHash] = await Promise.all([
    sha256Hex(outpostComparable),
    sha256Hex(ebayComparable)
  ]);
  return { outpostHash, ebayHash };
}

/**
 * Builds the read-only PULL preview diff (eBay -> Outpost).
 * Outpost-only fields are returned strictly in `protected_fields` and NEVER in `fields` changes.
 */
export async function buildPullPreview({ env, userId, actor, item, liveInventory, liveOffer, fallbackListing = null, selectedFields = null }) {
  const attrsParsed = parseAttributesObject(item.attributes);
  const outpostState = buildOutpostComparableState(item, attrsParsed.value);
  const ebayState = buildEbayComparableState(liveInventory, liveOffer, fallbackListing);
  const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
  const effectiveFloor = resolveItemEffectiveFloor(item);
  // Known non-persistence (e.g. condition_description on unsupported eBay condition enums):
  // excluded from conflicts and changed fields so it never produces a permanent phantom conflict.
  const condDescNp = await loadCondDescNonPersistenceContext(env?.DB, userId, item?.id);

  const candidateFields = [
    'listing_status',
    'quantity',
    'quantity_sold',
    'ebay_offer_id',
    'ebay_listing_id',
    'ebay_inventory_sku',
    'ebay_promoted_rate',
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
  ];

  const canonicalSelectedPull = canonicalizeSelectedFields(selectedFields);
  const selectedSet = canonicalSelectedPull !== null
    ? new Set(canonicalSelectedPull.filter(f => !OUTPOST_ONLY_SET.has(f) && PULL_ALLOWED_DIRECT_FIELDS.has(f)))
    : null;

  const fields = [];
  const allRiskFlags = [];
  const pullWarnings = [];
  const ebayOnlyAspectKeys = computeEbayOnlyAspectKeys(ebayState.aspects, outpostState.aspects);
  const certMismatch = buildCertMismatchNotice({ outpostState, ebayState });

  for (const field of candidateFields) {
    const outpostVal = outpostState[field];
    const ebayVal = ebayState[field];
    const isDescOmittedByApi = field === 'description' && ebayState._description_omitted && ebayState._description_source === 'omitted_by_ebay_api';
    if (isDescOmittedByApi) {
      fields.push({
        ...makeDiffField({
          field: 'description',
          outpost_value: outpostVal,
          ebay_value: null,
          proposed_value: null,
          winning_side: 'none',
          direction: 'pull',
          risk_flags: [],
          conflict: false,
          default_selected: false,
          isChanged: false
        }),
        omitted_by_ebay_api: true,
        ebay_source: 'omitted_by_ebay_api',
        ebay_display_label: 'Not returned by eBay API',
        reason: 'Not returned by eBay API; Outpost description preserved.'
      });
      continue;
    }
    // condition_description uses one treatment (known non-persistence plain note), so it never
    // raises a BLANK_OVERWRITE warning on pull; see CONDITION_DESCRIPTION_TREATMENT.
    const isBlankOverwrite = CONDITION_DESCRIPTION_TREATMENT.field !== field &&
      BLANK_OVERWRITE_GUARDED_FIELDS.includes(field) &&
      isBlankSyncFieldValue(field, ebayVal) &&
      !isBlankSyncFieldValue(field, outpostVal);
    const isNullOnEbay = ebayVal === null || ebayVal === undefined || (Array.isArray(ebayVal) && ebayVal.length === 0) || (field === 'aspects' && Object.keys(ebayVal || {}).length === 0);
    if (field === 'subtitle' && !String(outpostVal || '').trim() && !String(ebayVal || '').trim()) {
      continue;
    }
    if (isNullOnEbay && field !== 'quantity_sold' && field !== 'listing_status' && !isBlankOverwrite) {
      continue;
    }

    const isFieldEqual = valuesEqualNormalized(field, outpostVal, ebayVal);
    // Always evaluate price_below_floor on current_list_price even when Outpost and eBay agree on the price
    const rawRiskFlags = isFieldEqual && field !== 'current_list_price' ? [] : evaluateFieldRiskFlags(field, {
      outpostValue: outpostVal,
      ebayValue: ebayVal,
      proposedValue: ebayVal,
      effectiveFloor,
      outpostStatus: outpostState.status,
      ebayListingStatus: ebayState.raw_listing_status || ebayState.listing_status,
      ebayQtySold: ebayState.quantity_sold
    });
    const riskFlags = isFieldEqual && field === 'current_list_price'
      ? rawRiskFlags.filter(f => f.code === 'price_below_floor')
      : [...rawRiskFlags];

    if (isBlankOverwrite) {
      const boWarn = {
        code: 'BLANK_OVERWRITE',
        severity: 'warning',
        field,
        message: `Blank-overwrite guard: eBay ${field} is blank while Outpost has a non-blank value. Unchecked by default to prevent erasing Outpost data.`
      };
      riskFlags.push(boWarn);
      pullWarnings.push(boWarn);
    }

    const isStatusSoldConflict = (field === 'listing_status' || field === 'quantity_sold') &&
      riskFlags.some(f => f.code === 'status_conflict');
    const isCertConflict = field === 'cert_number' && riskFlags.some(f => f.code === 'cert_mismatch');
    const isSharedDiff = !EBAY_AUTHORITATIVE_SET.has(field) && !isFieldEqual;
    const condDescNpResult = field === 'condition_description'
      ? evaluateConditionDescriptionNonPersistence({
          outpostValue: outpostVal,
          ebayValue: ebayVal,
          ebayCondition: ebayState.condition,
          nonPersistentMeta: condDescNp.nonPersistentMeta,
          dismissedMeta: condDescNp.dismissedMeta,
          verifiedNonPersistentAudit: condDescNp.verifiedAudit
        })
      : null;
    const isKnownNonPersistent = Boolean(condDescNpResult?.isNonPersistent);
    const conflict = !isKnownNonPersistent && Boolean(isStatusSoldConflict || isCertConflict);

    // Safe defaults on pull (AI-008 Issue 20):
    // - Preserve photos-only default (image_urls) when changed and not pending manual review
    // - Shared/text/aspect fields default UNSELECTED so title/price/aspects require explicit choice
    // - Blank-overwrite fields never default selected
    // - Pending-review items (e.g. BottleBuddies OP-261023-JMXA) never default selected
    const pullPendingReview = isPullPendingReviewRequired(item, attrsParsed.value);
    let defaultSelected = false;
    if (isBlankOverwrite || pullPendingReview) {
      defaultSelected = false;
    } else if (selectedSet) {
      defaultSelected = selectedSet.has(field) && !isFieldEqual && !isStatusSoldConflict && field !== 'quantity_sold';
    } else if (!conflict && !isFieldEqual && field === 'image_urls') {
      defaultSelected = true;
    }

    const entry = makeDiffField({
      field,
      outpost_value: outpostVal,
      ebay_value: ebayVal,
      proposed_value: ebayVal,
      winning_side: conflict ? 'conflict' : (isSharedDiff ? 'conflict' : (isFieldEqual ? 'none' : 'ebay')),
      direction: 'pull',
      risk_flags: riskFlags,
      conflict,
      default_selected: defaultSelected,
      isChanged: !isFieldEqual
    });

    // Known non-persistence: never a conflict, never a changed field, never default selected.
    if (isKnownNonPersistent) {
      entry.changed = false;
      entry.conflict = false;
      entry.default_selected = false;
      entry.winning_side = 'none';
      entry.known_non_persistence = true;
      entry.non_persistence_reason = condDescNpResult?.reason || null;
      entry.non_persistence_source = condDescNpResult?.source || null;
      entry.condition_description_note = CONDITION_DESCRIPTION_TREATMENT.note;
    }

    if (field === 'current_list_price' && entry.risk_flags.length > 0) {
      allRiskFlags.push(...entry.risk_flags);
    } else if (riskFlags.length > 0) {
      allRiskFlags.push(...riskFlags);
    }
    if (field === 'aspects' && ebayOnlyAspectKeys.length > 0) {
      entry.meta = { ...(entry.meta || {}), ebay_only_aspects: ebayOnlyAspectKeys };
    }
    fields.push(entry);
  }

  // Explicitly surface status conflict row when Outpost says Listed and eBay ended/sold
  const statusRisk = evaluateFieldRiskFlags('status', {
    outpostStatus: outpostState.status,
    ebayListingStatus: ebayState.raw_listing_status || ebayState.listing_status,
    ebayQtySold: ebayState.quantity_sold
  });
  if (statusRisk.length > 0) {
    allRiskFlags.push(...statusRisk);
  }

  const protectedFields = [
    'unit_price',
    'true_total_cost',
    'addon_cost',
    'floor_price',
    'min_sell_price',
    'target_margin_pct',
    'target_net',
    'est_shipping_cost',
    'storage_location',
    'notes',
    'condition_notes',
    'cert_verified'
  ].map(f => ({
    field: f,
    outpost_value: outpostState[f],
    protected: true,
    ownership: 'outpost_only'
  }));

  const changedFields = fields.filter(f => f.changed);
  const selectedForApply = changedFields.filter(f => f.default_selected).map(f => f.field);
  const conflicts = [
    ...dupCheck.conflicts,
    ...fields.filter(f => f.conflict).map(f => ({
      type: f.field === 'cert_number' ? 'cert_mismatch' : 'status_conflict',
      field: f.field,
      outpost_value: f.outpost_value,
      ebay_value: f.ebay_value,
      non_mutating: true,
      default_selected: false,
      message: f.risk_flags.map(r => r.message).join(' ') || `Conflict on ${f.label}`
    }))
  ];

  // Sale conflict prompt (TUBR safeguard): never auto-create a sale or invent price/date
  const saleConflict = (outpostState.status === 'Listed' && (
    ['ENDED', 'COMPLETED', 'OUT_OF_STOCK', 'UNSOLD'].includes(String(ebayState.raw_listing_status || '').toUpperCase()) ||
    Number(ebayState.quantity_sold || 0) > 0
  ))
    ? {
      requires_confirmation: true,
      requires_real_sale_data: Number(ebayState.quantity_sold || 0) > 0,
      message: Number(ebayState.quantity_sold || 0) > 0
        ? `eBay reports ${ebayState.quantity_sold} sold, Outpost says Listed. Mark Sold? Requires real sale price, shipping, date, and order ID.`
        : 'eBay listing ended, Outpost says Listed. Mark Sold or Unsold? Confirm with real sale data if sold.'
    }
    : null;

  const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);
  const payloadHash = await sha256Hex({
    direction: 'pull',
    selected_fields: selectedSet ? [...selectedSet].sort() : selectedForApply
  });
  const previewToken = await createPreviewToken(env, {
    item_id: item.id,
    user_id: userId,
    actor,
    direction: 'pull',
    operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
    payload_hash: payloadHash,
    selected_fields: selectedSet ? [...selectedSet].sort() : selectedForApply,
    outpost_hash: outpostHash,
    ebay_hash: ebayHash
  });

  const summary = buildConfirmSummary({
    operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
    listingId: ebayState.ebay_listing_id || item.ebay_listing_id,
    changedFields: selectedForApply,
    availableChangedCount: changedFields.length,
    unchangedProtected: ['Cost, floor, target net, notes, and storage location']
  });

  const syncMeta = await computePreviewSyncMetadata({
    db: env?.DB,
    userId,
    item,
    outpostState,
    ebayState,
    liveOffer
  });
  for (const f of fields) {
    f.sync_status = resolveFieldSyncStatusEntry(f.field, f.changed, syncMeta.field_sync_status, syncMeta.baseline_present);
    if (!Object.prototype.hasOwnProperty.call(syncMeta.field_sync_status, f.field)) {
      syncMeta.field_sync_status[f.field] = f.sync_status;
    }
  }

  // eBay holding extra aspect keys is never an "Outpost newer" or "In sync" Item Specifics
  // badge: a push merges into live aspects and does not delete live-only keys.
  if (ebayOnlyAspectKeys.length > 0) {
    syncMeta.field_sync_status.aspects = 'differs';
    const aspectsPullField = fields.find(f => f.field === 'aspects');
    if (aspectsPullField) aspectsPullField.sync_status = 'differs';
  }

  // Canonical field model: one source of truth for the pull diff, the push preview, and badges.
  const synthesizedAspects = describeSynthesizedAspects({
    ebayAspects: ebayState.aspects || {},
    outpostAspects: attrsParsed.value?.ebay_aspects && typeof attrsParsed.value.ebay_aspects === 'object'
      ? attrsParsed.value.ebay_aspects
      : (outpostState.aspects || {}),
    direction: 'pull'
  });
  const canonical = buildCanonicalComparison({
    fields,
    direction: 'pull',
    fieldSyncStatus: syncMeta.field_sync_status
  });
  for (const nf of canonical.not_compared) {
    syncMeta.field_sync_status[nf.field] = 'not_compared';
  }

  return {
    success: true,
    operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
    direction: 'pull',
    item_id: item.id,
    sku: item.sku || null,
    title: item.item_name || null,
    ebay_listing_id: ebayState.ebay_listing_id || item.ebay_listing_id || null,
    ebay_offer_id: ebayState.ebay_offer_id || item.ebay_offer_id || null,
    ebay_inventory_sku: ebayState.ebay_inventory_sku || item.ebay_inventory_sku || null,
    actor,
    preview_token: previewToken,
    payload_hash: payloadHash,
    outpost_hash: outpostHash,
    ebay_hash: ebayHash,
    confirm_summary: summary,
    blocked_by_duplicate: dupCheck.blocked,
    duplicate_conflicts: dupCheck.conflicts,
    sale_conflict: saleConflict,
    conflicts,
    known_non_persistence: fields
      .filter(f => f.known_non_persistence)
      .map(f => ({
        field: f.field,
        reason: f.non_persistence_reason || null,
        source: f.non_persistence_source || null
      })),
    risk_flags: allRiskFlags,
    warnings: pullWarnings,
    fields,
    changed_fields: changedFields,
    unchanged_fields: fields.filter(f => !f.changed),
    protected_fields: protectedFields,
    selected_fields_default: selectedForApply,
    changed_count: changedFields.length,
    selected_count: selectedForApply.length,
    no_changes: changedFields.length === 0,
    field_sync_status: syncMeta.field_sync_status,
    baseline_present: syncMeta.baseline_present,
    ebay_offer_metadata: syncMeta.ebay_offer_metadata,
    canonical,
    synthesized_aspects: synthesizedAspects,
    cert_mismatch: certMismatch,
    condition_description_note: CONDITION_DESCRIPTION_TREATMENT.note
  };
}

function snapshotValuesDiffer(field, a, b) {
  const normA = getHashPayloadForField(field, normalizeSnapshotFieldValue(field, a));
  const normB = getHashPayloadForField(field, normalizeSnapshotFieldValue(field, b));
  return canonicalizeJson(normA) !== canonicalizeJson(normB);
}

/**
 * Live eBay aspect keys that Outpost does not store. A push merges into live aspects
 * and never deletes live-only keys, so these keys must never let the Item Specifics
 * badge claim Outpost newer (or In sync).
 */
function computeEbayOnlyAspectKeys(liveAspects, outpostAspects) {
  const safeLive = liveAspects && typeof liveAspects === 'object' && !Array.isArray(liveAspects) ? liveAspects : {};
  const safeOutpost = outpostAspects && typeof outpostAspects === 'object' && !Array.isArray(outpostAspects) ? outpostAspects : {};
  const outpostAliases = new Set();
  for (const k of Object.keys(safeOutpost)) {
    const alias = normalizeAspectKeyAlias(k);
    if (alias) outpostAliases.add(alias);
  }
  const extra = [];
  for (const k of Object.keys(safeLive)) {
    const alias = normalizeAspectKeyAlias(k);
    if (alias && !outpostAliases.has(alias)) extra.push(String(k).trim());
  }
  return extra.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
}

/**
 * Non-mutating cert identity discrepancy flag (for example Outpost CU30123 vs eBay CU30128).
 * Both identity facts stay untouched: this notice is a warning only, never default-selected,
 * and never part of a push patch.
 */
function buildCertMismatchNotice({ outpostState, ebayState }) {
  const opCert = String(outpostState?.cert_number || '').trim();
  const ebCert = String(ebayState?.cert_number || '').trim();
  if (!opCert || !ebCert) return null;
  if (opCert.toUpperCase() === ebCert.toUpperCase()) return null;
  return {
    code: 'cert_mismatch',
    type: 'cert_mismatch',
    field: 'cert_number',
    severity: 'high',
    non_mutating: true,
    default_selected: false,
    outpost_value: opCert,
    ebay_value: ebCert,
    message: `Cert mismatch: Outpost has "${opCert}", eBay has "${ebCert}". Verify physical hologram before overwriting. This flag never changes either cert number.`
  };
}

/**
 * Removes cert-number aspect keys (any alias of the cert_number field) from an aspects
 * map before a push merge, so a push can never overwrite the live certification number.
 * Locked key names are appended to lockedKeys for diagnostics.
 */
export function stripCertNumberAspects(aspects, lockedKeys = []) {
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(aspects || {})) {
    const name = String(rawKey || '').trim();
    if (!name) continue;
    if (isCertAspectName(name)) {
      if (!lockedKeys.includes(name)) lockedKeys.push(name);
      continue;
    }
    out[rawKey] = rawVal;
  }
  return out;
}

function sanitizeImplicitAspectsPatch(rawAspects) {
  if (!rawAspects || typeof rawAspects !== 'object' || Array.isArray(rawAspects)) return null;
  const out = {};
  const sortedKeys = Object.keys(rawAspects).sort((a, b) => a.trim().localeCompare(b.trim()));
  for (const rawName of sortedKeys) {
    const rawValue = rawAspects[rawName];
    const name = String(rawName || '').trim();
    if (!name) continue;
    const rawList = Array.isArray(rawValue) ? rawValue : [rawValue];
    const values = [];
    for (const entry of rawList) {
      if (entry === null || entry === undefined) continue;
      const clean = String(entry).trim();
      if (clean && !values.includes(clean)) values.push(clean);
    }
    if (values.length > 0) out[name] = values.slice(0, MAX_ASPECT_VALUES_PER_NAME);
  }
  const cleaned = stripPlaceholderBrandFromAspects(out).aspects;
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/**
 * Builds the read-only PUSH preview diff (Outpost -> eBay).
 * Preserves revise-item diff semantics (`description_replace`, `aspects` merge, 4000-char guard, weight drop).
 * When `patch` is empty (e.g. opened from Reconcile Queue "Push Diff"), compares current normalized
 * Outpost state against live eBay so the modal matches Reconcile instead of showing 0 fields.
 * Push-protected fields (price, quantity, shipping, photos) default UNCHECKED unless explicitly included.
 */
export async function buildPushPreview({
  env,
  userId,
  actor,
  item,
  liveInventory,
  liveOffer,
  patch = {},
  selectedFields = null,
  includeStoredAspectsWhenOmitted = false,
  snapshotRow = null,
  verifiedNonPersistentAudit = null,
  browseLiveDescription = null,
  confirmDescriptionReplacement = false
}) {
  const attrsParsed = parseAttributesObject(item.attributes);
  const outpostState = buildOutpostComparableState(item, attrsParsed.value);
  const ebayState = buildEbayComparableState(liveInventory, liveOffer, null, {
    browseLiveDescription,
    listingId: item?.ebay_listing_id
  });
  const confirmDescReplace = Boolean(confirmDescriptionReplacement || patch?.confirm_description_replacement === true);
  const dupCheck = await checkDuplicateItemConflicts(env.DB, userId, item);
  const effectiveFloor = resolveItemEffectiveFloor(item);

  const isImplicitCompare = !patch || Object.keys(patch).length === 0;
  const implicitTitle = isImplicitCompare && outpostState.title
    ? String(outpostState.title).trim()
    : undefined;
  const implicitDescription = isImplicitCompare && String(outpostState.description || '').trim().length > 0
    ? String(outpostState.description)
    : undefined;
  const implicitConditionDescription = isImplicitCompare && String(outpostState.condition_description || '').trim().length > 0
    ? String(outpostState.condition_description).trim()
    : undefined;
  const implicitAspects = (isImplicitCompare || includeStoredAspectsWhenOmitted)
    ? sanitizeImplicitAspectsPatch(outpostState.aspects)
    : null;
  const implicitPrice = isImplicitCompare && Number.isFinite(Number(outpostState.current_list_price)) && Number(outpostState.current_list_price) > 0
    ? Number(outpostState.current_list_price)
    : undefined;
  const implicitQty = isImplicitCompare && Number.isInteger(Number(outpostState.quantity)) && Number(outpostState.quantity) >= 0
    ? Number(outpostState.quantity)
    : undefined;
  const implicitPhotos = isImplicitCompare && Array.isArray(outpostState.image_urls) && outpostState.image_urls.length > 0
    ? outpostState.image_urls
    : undefined;

  const hasTitle = patch.title !== undefined || (implicitTitle !== undefined && snapshotValuesDiffer('title', implicitTitle, ebayState.title));
  const hasDescription = patch.description !== undefined || (implicitDescription !== undefined && snapshotValuesDiffer('description', implicitDescription, ebayState.description));
  const hasDescriptionReplace = patch.description_replace !== undefined;
  const hasConditionDescription = patch.condition_description !== undefined || (implicitConditionDescription !== undefined && snapshotValuesDiffer('condition_description', implicitConditionDescription, ebayState.condition_description));
  const hasAspects = patch.aspects !== undefined || Boolean(implicitAspects);
  const hasPrice = patch.current_list_price !== undefined || patch.price !== undefined || (implicitPrice !== undefined && snapshotValuesDiffer('current_list_price', implicitPrice, ebayState.current_list_price));
  const hasQuantity = patch.quantity !== undefined || (implicitQty !== undefined && snapshotValuesDiffer('quantity', implicitQty, ebayState.quantity));
  const hasPhotos = patch.image_urls !== undefined || (implicitPhotos !== undefined && snapshotValuesDiffer('image_urls', implicitPhotos, ebayState.image_urls));

  const liveTitle = String(liveInventory?.product?.title || '').trim();
  const requestedTitle = hasTitle ? String(patch.title !== undefined ? patch.title : implicitTitle).trim() : liveTitle;

  const liveDescription = String(ebayState.description || '');
  let nextDescription = liveDescription;
  let descriptionMatches = [];
  const warnings = [];
  const effectiveItemBrand = resolveEffectiveItemBrand(item, attrsParsed.value);
  if (hasDescription) {
    const rawInput = String(patch.description !== undefined ? patch.description : implicitDescription);
    const brandCleaned = stripPlaceholderBrandFromDescription(rawInput, effectiveItemBrand);
    const rawNext = brandCleaned.cleaned;
    nextDescription = sanitizeEbayDescription(rawNext);
    if (brandCleaned.changed) {
      warnings.push({
        code: 'PLACEHOLDER_BRAND_REMOVED',
        message: `Removed ${brandCleaned.removedCount} placeholder Brand row(s) from description copy because item brand is missing or placeholder.`
      });
    }
    if (nextDescription !== rawNext) {
      warnings.push({
        code: 'EBAY_DESCRIPTION_SANITIZED',
        message: 'Removed off-eBay URLs, links, bare domains, or contact info from listing description.'
      });
    }
  } else if (hasDescriptionReplace && Array.isArray(patch.description_replace)) {
    const applied = applyDescriptionReplace(liveDescription, patch.description_replace);
    nextDescription = sanitizeEbayDescription(applied.nextDescription);
    descriptionMatches = applied.matches;
    warnings.push(...applied.warnings);
    if (nextDescription !== applied.nextDescription) {
      warnings.push({
        code: 'EBAY_DESCRIPTION_SANITIZED',
        message: 'Removed off-eBay URLs, links, bare domains, or contact info from listing description.'
      });
    }
  }
  const descriptionChanged = (hasDescription || hasDescriptionReplace) &&
    snapshotValuesDiffer('description', nextDescription, liveDescription);
  const inventoryDescriptionSkipped = descriptionChanged && nextDescription.length > INVENTORY_DESCRIPTION_MAX_CHARS;
  if (descriptionChanged && nextDescription.length > OFFER_DESCRIPTION_MAX_CHARS) {
    warnings.push({
      code: 'OFFER_DESCRIPTION_TRUNCATED',
      message: `Description exceeds eBay's ${OFFER_DESCRIPTION_MAX_CHARS}-character offer limit (${nextDescription.length} chars) and must be shortened before pushing.`
    });
  }
  const liveWeight = liveInventory?.packageWeightAndSize?.weight;
  const inventoryWeightDropped = Boolean(liveWeight) && !(Number(liveWeight.value) > 0);

  const liveAspects = liveInventory?.product?.aspects &&
    typeof liveInventory.product.aspects === 'object' &&
    !Array.isArray(liveInventory.product.aspects)
    ? liveInventory.product.aspects
    : {};
  const brandRequiredByCategory = isBrandRequiredByCategory(item, attrsParsed.value);
  const storedExplicitAspects = attrsParsed.value?.ebay_aspects &&
    typeof attrsParsed.value.ebay_aspects === 'object' &&
    !Array.isArray(attrsParsed.value.ebay_aspects)
    ? attrsParsed.value.ebay_aspects
    : {};
  const storedBrandStrip = stripPlaceholderBrandFromAspects(storedExplicitAspects);
  let mergedAspects = { ...liveAspects };
  let aspectsDiff = { added: [], updated: [], removed: [], unchanged_names: Object.keys(liveAspects).length };
  let aspectsChanged = false;
  const placeholderBrandRemovals = [];
  const storedOrPatchPlaceholderKeys = new Set(storedBrandStrip.removedKeys);
  const certMismatch = buildCertMismatchNotice({ outpostState, ebayState });
  const rawAspectsInput = patch.aspects !== undefined ? patch.aspects : implicitAspects;
  const sanitizedInputRes = rawAspectsInput
    ? stripPlaceholderBrandFromAspects(rawAspectsInput)
    : { aspects: null, removedKeys: [] };
  for (const k of sanitizedInputRes.removedKeys) storedOrPatchPlaceholderKeys.add(k);
  // Cert identity is never mutated by a push: when Outpost and eBay disagree on the cert
  // number, the certification aspect stays at the live value and cert_mismatch is surfaced.
  const certAspectLockedKeys = [];
  const sanitizedAspectsInput = sanitizedInputRes.aspects && Object.keys(sanitizedInputRes.aspects).length > 0
    ? sanitizedInputRes.aspects
    : null;
  const aspectsInput = sanitizedAspectsInput && certMismatch
    ? stripCertNumberAspects(sanitizedAspectsInput, certAspectLockedKeys)
    : sanitizedAspectsInput;
  if (hasAspects && aspectsInput) {
    const merged = mergeAspects(liveAspects, aspectsInput);
    mergedAspects = merged.mergedAspects;
    aspectsDiff = { added: merged.added, updated: merged.updated, removed: [], unchanged_names: merged.unchanged };
  }
  // AI-004 / SYNC-019: enforce both halves of the Brand contract across live + stored/explicit aspects
  let emittedBrandRequired = false;
  for (const k of Object.keys(mergedAspects)) {
    if (k.trim().toLowerCase() !== 'brand') continue;
    const vals = (Array.isArray(mergedAspects[k]) ? mergedAspects[k] : [mergedAspects[k]])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean);
    const allPlaceholder = vals.length > 0 && vals.every(v => !cleanBrandValue(v));
    if (!allPlaceholder) continue;
    if (brandRequiredByCategory) {
      emittedBrandRequired = true;
      warnings.push({
        code: 'BRAND_REQUIRED_BY_CATEGORY',
        severity: 'warning',
        field: 'aspects',
        aspect: k,
        value: vals.join(', '),
        message: `Category requires Brand aspect; placeholder "${vals.join(', ')}" will not be auto-removed. Verify category or real brand.`
      });
    } else {
      delete mergedAspects[k];
      if (!placeholderBrandRemovals.includes(k)) placeholderBrandRemovals.push(k);
      if (!aspectsDiff.removed.includes(k)) aspectsDiff.removed.push(k);
      warnings.push({
        code: 'PLACEHOLDER_BRAND_ASPECT_REMOVAL',
        severity: 'info',
        field: 'aspects',
        aspect: k,
        value: vals.join(', '),
        message: `Proposed removal of placeholder Brand aspect ("${vals.join(', ')}") because no real brand applies.`
      });
    }
  }
  if (!brandRequiredByCategory && storedOrPatchPlaceholderKeys.size > 0) {
    for (const k of storedOrPatchPlaceholderKeys) {
      if (placeholderBrandRemovals.some(existing => existing.toLowerCase() === k.toLowerCase())) continue;
      placeholderBrandRemovals.push(k);
      if (!aspectsDiff.removed.includes(k)) aspectsDiff.removed.push(k);
      warnings.push({
        code: 'PLACEHOLDER_BRAND_ASPECT_REMOVAL',
        severity: 'info',
        field: 'aspects',
        aspect: k,
        value: 'placeholder',
        message: `Stripped placeholder Brand aspect ("${k}") from stored/proposed attributes because no real brand applies.`
      });
    }
  }
  if (brandRequiredByCategory && !emittedBrandRequired) {
    const hasRealBrandInMerged = Object.entries(mergedAspects).some(([k, rawV]) => {
      if (k.trim().toLowerCase() !== 'brand') return false;
      const vals = Array.isArray(rawV) ? rawV : [rawV];
      return vals.some(v => Boolean(cleanBrandValue(v)));
    });
    if (!hasRealBrandInMerged) {
      const hasStoredPlaceholder = storedOrPatchPlaceholderKeys.size > 0;
      warnings.push({
        code: 'BRAND_REQUIRED_BY_CATEGORY',
        severity: 'warning',
        field: 'aspects',
        aspect: 'Brand',
        value: hasStoredPlaceholder ? 'placeholder' : '',
        message: 'Category requires Brand aspect, but item only has a placeholder or empty Brand. Verify category or real brand before pushing.'
      });
    }
  }
  const semRemovalRes = classifySemanticAspectRemovals({
    liveAspects: mergedAspects,
    outpostAspects: outpostState.aspects || {},
    item,
    attrs: attrsParsed.value
  });
  if (semRemovalRes.semantic_removals.length > 0) {
    mergedAspects = semRemovalRes.cleanedAspects;
    for (const rk of semRemovalRes.semantic_removals) {
      if (!aspectsDiff.removed.includes(rk)) aspectsDiff.removed.push(rk);
    }
    warnings.push(...semRemovalRes.infoNotices);
  }
  const aspectSemanticCheck = validateAspectSemantics(mergedAspects, item, attrsParsed.value);
  const aspectsRiskFlags = [];
  if (aspectSemanticCheck.hasWarnings) {
    for (const sw of aspectSemanticCheck.warnings) {
      if (sw.severity === 'warning') {
        warnings.push(sw);
        aspectsRiskFlags.push(sw);
      }
    }
  }
  // AI-008 Issue 7/9: Flag placeholder Genre values (e.g. Genre: Other) in push preview
  for (const [gKey, gRaw] of Object.entries(mergedAspects || {})) {
    if (String(gKey || '').trim().toLowerCase() !== 'genre') continue;
    const gVals = (Array.isArray(gRaw) ? gRaw : [gRaw])
      .map(v => String(v == null ? '' : v).trim())
      .filter(Boolean);
    const placeholderGenres = gVals.filter(v => isPlaceholderGenreValue(v));
    if (placeholderGenres.length > 0) {
      const gw = {
        code: 'PLACEHOLDER_GENRE_ASPECT',
        severity: 'warning',
        field: 'aspects',
        aspect: gKey,
        value: placeholderGenres.join(', '),
        message: `Placeholder Genre aspect ("${placeholderGenres.join(', ')}") detected. Replace with a specific genre or clear it before pushing.`
      };
      warnings.push(gw);
      aspectsRiskFlags.push(gw);
    }
  }
  aspectsChanged = snapshotValuesDiffer('aspects', mergedAspects, liveAspects);

  const requestedPrice = hasPrice
    ? Number(patch.current_list_price !== undefined ? patch.current_list_price : (patch.price !== undefined ? patch.price : implicitPrice))
    : ebayState.current_list_price;
  const requestedQty = hasQuantity ? Number(patch.quantity !== undefined ? patch.quantity : implicitQty) : ebayState.quantity;
  const requestedPhotos = hasPhotos && Array.isArray(patch.image_urls !== undefined ? patch.image_urls : implicitPhotos)
    ? Array.from(new Set((patch.image_urls !== undefined ? patch.image_urls : implicitPhotos).map(u => normalizeHttps(u) || String(u || '').trim()).filter(Boolean)))
    : ebayState.image_urls;

  const canonicalSelected = canonicalizeSelectedFields(selectedFields);
  const explicitSelectedSet = canonicalSelected !== null
    ? new Set(canonicalSelected)
    : null;

  const fields = [];
  const allRiskFlags = [];
  // Live-only eBay aspect keys are never removed by a push, so they cannot read as Outpost newer.
  const ebayOnlyAspectKeys = computeEbayOnlyAspectKeys(liveAspects, aspectsInput || outpostState.aspects || {});

  // Title
  const titleDiffers = isImplicitCompare
    ? (hasTitle && snapshotValuesDiffer('title', requestedTitle, liveTitle))
    : (hasTitle && requestedTitle !== liveTitle);
  const titleRisk = evaluateFieldRiskFlags('title', {
    outpostValue: hasTitle ? requestedTitle : outpostState.title,
    ebayValue: liveTitle,
    proposedValue: requestedTitle
  });
  const titleDiff = makeDiffField({
    field: 'title',
    outpost_value: hasTitle ? requestedTitle : outpostState.title,
    ebay_value: liveTitle,
    proposed_value: titleDiffers ? requestedTitle : liveTitle,
    winning_side: titleDiffers ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: titleRisk,
    default_selected: titleDiffers && (!explicitSelectedSet || explicitSelectedSet.has('title'))
  });
  if (isImplicitCompare && !titleDiffers) titleDiff.changed = false;
  fields.push(titleDiff);
  allRiskFlags.push(...titleRisk);

  // Subtitle (push-protected, optional, omitted from changed_fields when empty on both sides)
  const hasSubtitle = patch.subtitle !== undefined;
  const subtitleExplicitlySelected = explicitSelectedSet !== null && explicitSelectedSet.has('subtitle');
  const liveSubtitle = String(ebayState.subtitle || '').trim();
  const outpostSubtitle = String(outpostState.subtitle || '').trim();
  const requestedSubtitle = hasSubtitle ? String(patch.subtitle == null ? '' : patch.subtitle).trim() : outpostSubtitle;
  const subtitleDiffers = requestedSubtitle !== liveSubtitle;
  const subtitleRequested = hasSubtitle || subtitleExplicitlySelected;
  const subtitleChanged = subtitleRequested && subtitleDiffers;
  if (requestedSubtitle || liveSubtitle || hasSubtitle || subtitleExplicitlySelected) {
    const subtitleRisk = [];
    if (subtitleChanged && requestedSubtitle.length > 0) {
      const subWarn = {
        code: 'SUBTITLE_UPGRADE_FEE_NOTICE',
        severity: 'warning',
        field: 'subtitle',
        message: 'eBay may charge a paid listing upgrade fee when adding or revising a non-empty subtitle. Verify Seller Hub fees before confirming.'
      };
      subtitleRisk.push(subWarn);
      warnings.push(subWarn);
      allRiskFlags.push(subWarn);
    }
    fields.push(makeDiffField({
      field: 'subtitle',
      outpost_value: requestedSubtitle,
      ebay_value: liveSubtitle,
      proposed_value: subtitleChanged ? requestedSubtitle : liveSubtitle,
      winning_side: subtitleChanged ? 'outpost' : 'none',
      direction: 'push',
      risk_flags: subtitleRisk,
      default_selected: false,
      isChanged: subtitleChanged
    }));
  }

  // Condition field - normalized diff using valuesEqualNormalized logic.
  // Condition is push-protected: it is only surfaced as a push diff when the caller explicitly
  // requests it via patch.condition or selected_fields including 'condition'. Otherwise the field
  // is still listed for visibility with changed=false so a title/description/aspects push never
  // silently rewrites the live eBay condition.
  const hasCondition = patch.condition !== undefined;
  const conditionExplicitlySelected = explicitSelectedSet !== null && explicitSelectedSet.has('condition');
  const conditionRequested = hasCondition || conditionExplicitlySelected;
  const outpostCondition = String(outpostState.condition || '').trim() || null;
  // When a condition patch is supplied, the requested value is what the preview proposes and
  // compares against live eBay. Otherwise the stored Outpost condition is the reference value.
  const requestedCondition = hasCondition
    ? (String(patch.condition == null ? '' : patch.condition).trim() || null)
    : outpostCondition;
  const liveCondition = String(ebayState.condition || '').trim() || null;
  const conditionEqual = valuesEqualNormalized('condition', requestedCondition, liveCondition);
  const conditionDiffers = !conditionEqual;
  const conditionChanged = conditionRequested && conditionDiffers;
  const conditionRisk = conditionChanged
    ? evaluateFieldRiskFlags('condition', {
      outpostValue: requestedCondition,
      ebayValue: liveCondition,
      proposedValue: requestedCondition,
    })
    : [];
  // Derive allowed eBay condition enums from known inventory enums
  const allAllowed = INVENTORY_CONDITION_ENUMS.filter(e => typeof e === 'string');
  const conditionField = makeDiffField({
    field: 'condition',
    outpost_value: requestedCondition,
    ebay_value: liveCondition,
    proposed_value: conditionChanged ? requestedCondition : liveCondition,
    winning_side: conditionChanged ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: conditionRisk,
    default_selected: conditionChanged && (!explicitSelectedSet || explicitSelectedSet.has('condition')),
    isChanged: conditionChanged,
    meta: {
      category_valid: conditionEqual || liveCondition == null,
      allowed_values: allAllowed,
    },
  });
  fields.push(conditionField);
  allRiskFlags.push(...conditionRisk);

  // AI-008 Issues 5 & 6: Sealed overclaim, cert-with-placeholder block, and materially richer live copy downgrade guard
  let blockedByGuard = false;
  let pushBlockedReason = null;
  const sealedPushCtx = {
    item,
    attrs: attrsParsed.value,
    condition: item?.item_condition || ebayState.condition || attrsParsed.value?.condition || ''
  };
  const descPlaceholderCheck = (hasDescription || hasDescriptionReplace)
    ? detectPlaceholderInCopyWhenCertExists(item, attrsParsed.value, nextDescription)
    : { blocked: false, code: null, matches: [], message: null };
  const descDowngradeCheck = descriptionChanged
    ? evaluateDescriptionDowngrade(liveDescription, nextDescription, { item, attrs: attrsParsed.value })
    : { downgrade_detected: false, code: null, live_plain_len: 0, next_plain_len: 0, char_loss_pct: 0, dropped_live_tokens: [], message: null };
  const titleSealedUnsupported = hasTitle && requestedTitle !== liveTitle && containsUnsupportedSealedClaim(requestedTitle, sealedPushCtx);
  const descSealedUnsupported = descriptionChanged && containsUnsupportedSealedClaim(nextDescription, sealedPushCtx);

  if (descPlaceholderCheck.blocked) {
    blockedByGuard = true;
    pushBlockedReason = descPlaceholderCheck.code;
    warnings.push({
      code: descPlaceholderCheck.code,
      severity: 'blocking',
      field: 'description',
      matches: descPlaceholderCheck.matches,
      message: descPlaceholderCheck.message
    });
    allRiskFlags.push({
      code: descPlaceholderCheck.code,
      severity: 'blocking',
      field: 'description',
      message: descPlaceholderCheck.message
    });
  }
  if (descDowngradeCheck.downgrade_detected) {
    warnings.push({
      code: descDowngradeCheck.code,
      severity: 'warning',
      field: 'description',
      live_plain_len: descDowngradeCheck.live_plain_len,
      next_plain_len: descDowngradeCheck.next_plain_len,
      char_loss_pct: descDowngradeCheck.char_loss_pct,
      dropped_live_tokens: descDowngradeCheck.dropped_live_tokens,
      message: descDowngradeCheck.message
    });
    allRiskFlags.push({
      code: descDowngradeCheck.code,
      severity: 'warning',
      field: 'description',
      message: descDowngradeCheck.message
    });
  }
  if (titleSealedUnsupported) {
    const sw = {
      code: 'SEALED_CLAIM_UNSUPPORTED',
      severity: 'warning',
      field: 'title',
      message: 'Unsupported "sealed" claim in title without New condition and unbroken packaging evidence. Defaulted unchecked.'
    };
    warnings.push(sw);
    allRiskFlags.push(sw);
    titleDiff.risk_flags = [...(titleDiff.risk_flags || []), sw];
    titleDiff.default_selected = false;
  }
  if (descSealedUnsupported) {
    warnings.push({
      code: 'SEALED_CLAIM_UNSUPPORTED',
      severity: 'warning',
      field: 'description',
      message: 'Unsupported "sealed" claim in description without New condition and unbroken packaging evidence. Defaulted unchecked.'
    });
  }

  // Description
  const descRawDiffers = snapshotValuesDiffer('description', outpostState.description, liveDescription);
  const descUnmanaged = ebayState._managed_status === 'unmanaged';
  const descOmittedBySellApi = Boolean(ebayState._description_omitted);
  const descOmittedWithoutBrowse = descOmittedBySellApi && ebayState._description_source === 'omitted_by_ebay_api';
  const descDisplayLabel = ebayState._description_source === 'browse_live'
    ? (descUnmanaged ? 'Live buyer description (unmanaged listing)' : 'Live buyer description (omitted by Sell Inventory API)')
    : (descOmittedWithoutBrowse ? 'Not returned by eBay API' : 'Sell Inventory');
  if (hasDescription || hasDescriptionReplace || descRawDiffers || descOmittedBySellApi) {
    const descRiskFlags = [];
    if (descUnmanaged) {
      const uw = {
        code: 'DESCRIPTION_SUPPRESSED_UNMANAGED',
        severity: 'info',
        field: 'description',
        message: 'Description diff and push are suppressed on unmanaged listings until adopted into Sell Inventory.'
      };
      descRiskFlags.push(uw);
      warnings.push(uw);
    } else if (descOmittedBySellApi && !confirmDescReplace && descriptionChanged) {
      const rw = {
        code: 'DESCRIPTION_REPLACEMENT_CONFIRM_REQUIRED',
        severity: 'warning',
        field: 'description',
        message: ebayState._description_source === 'browse_live'
          ? 'Sell Inventory API omitted listingDescription. Review the side-by-side live buyer description and confirm replacement before pushing.'
          : 'Not returned by eBay API. Outpost keeps your description untouched until you explicitly confirm a side-by-side replacement preview.'
      };
      descRiskFlags.push(rw);
      if (explicitSelectedSet && explicitSelectedSet.has('description')) {
        warnings.push(rw);
      }
    }
    if (descPlaceholderCheck.blocked) {
      descRiskFlags.push({
        code: descPlaceholderCheck.code,
        severity: 'blocking',
        field: 'description',
        message: descPlaceholderCheck.message
      });
    }
    if (descDowngradeCheck.downgrade_detected) {
      descRiskFlags.push({
        code: descDowngradeCheck.code,
        severity: 'warning',
        field: 'description',
        message: descDowngradeCheck.message
      });
    }
    if (descSealedUnsupported) {
      descRiskFlags.push({
        code: 'SEALED_CLAIM_UNSUPPORTED',
        severity: 'warning',
        field: 'description',
        message: 'Unsupported "sealed" claim in description without New condition and unbroken packaging evidence.'
      });
    }
    const suppressDescSelect =
      descUnmanaged ||
      (descOmittedBySellApi && !confirmDescReplace) ||
      descPlaceholderCheck.blocked ||
      descDowngradeCheck.downgrade_detected ||
      descSealedUnsupported;
    const descField = {
      ...makeDiffField({
        field: 'description',
        outpost_value: hasDescription || hasDescriptionReplace ? nextDescription : outpostState.description,
        ebay_value: descOmittedWithoutBrowse ? null : liveDescription,
        proposed_value: descriptionChanged ? nextDescription : (descOmittedWithoutBrowse ? null : liveDescription),
        winning_side: descUnmanaged || (descOmittedWithoutBrowse && !confirmDescReplace)
          ? 'none'
          : (descriptionChanged ? 'outpost' : 'none'),
        direction: 'push',
        risk_flags: descRiskFlags,
        default_selected: descriptionChanged && !suppressDescSelect && (!explicitSelectedSet || explicitSelectedSet.has('description')),
        meta: {
          from_length: descOmittedWithoutBrowse ? null : liveDescription.length,
          to_length: nextDescription.length,
          live_plain_len: descDowngradeCheck.live_plain_len,
          next_plain_len: descDowngradeCheck.next_plain_len,
          char_loss_pct: descDowngradeCheck.char_loss_pct,
          dropped_live_tokens: descDowngradeCheck.dropped_live_tokens,
          downgrade_detected: descDowngradeCheck.downgrade_detected,
          placeholder_blocked: descPlaceholderCheck.blocked,
          description_matches: descriptionMatches,
          inventory_description_skipped: inventoryDescriptionSkipped
        }
      }),
      omitted_by_ebay_api: descOmittedWithoutBrowse,
      ebay_source: ebayState._description_source,
      ebay_display_label: descDisplayLabel,
      suppressed: descUnmanaged,
      suppression_reason: descUnmanaged ? 'unmanaged_listing' : null,
      requires_replacement_confirm: !descUnmanaged && descOmittedBySellApi,
      replacement_confirmed: confirmDescReplace
    };
    if (descUnmanaged) {
      descField.changed = false;
    } else if (isImplicitCompare && !descriptionChanged) {
      descField.changed = false;
    }
    fields.push(descField);
  }

  // Condition Description (buyer-facing, capped at 1000 chars for eBay Inventory API)
  const liveConditionDescription = String(ebayState.condition_description || '').trim();
  const rawCondDescNext = hasConditionDescription
    ? String(patch.condition_description !== undefined ? patch.condition_description : implicitConditionDescription).trim()
    : liveConditionDescription;
  const conditionDescriptionTruncated = hasConditionDescription && rawCondDescNext.length > CONDITION_DESCRIPTION_MAX_CHARS;
  const nextConditionDescription = conditionDescriptionTruncated
    ? rawCondDescNext.slice(0, CONDITION_DESCRIPTION_MAX_CHARS)
    : rawCondDescNext;
  let conditionDescriptionChanged = hasConditionDescription &&
    snapshotValuesDiffer('condition_description', nextConditionDescription, liveConditionDescription);
  const liveCondUpper = String(ebayState.condition || '').toUpperCase();
  const knownNonPersistence = [];
  let condDescNonPersistent = { isNonPersistent: false, reason: null, source: null };
  const outpostCondDescCandidate = String(outpostState.condition_description || '').trim();
  if (outpostCondDescCandidate && snapshotValuesDiffer('condition_description', outpostCondDescCandidate, liveConditionDescription)) {
    const outpostCondHash = await sha256Hex(normalizeConditionDescriptionForSnapshot(outpostCondDescCandidate));
    const npCtx = await loadCondDescNonPersistenceContext(env?.DB, userId, item?.id, snapshotRow, verifiedNonPersistentAudit);
    condDescNonPersistent = evaluateConditionDescriptionNonPersistence({
      outpostValue: hasConditionDescription ? nextConditionDescription : outpostCondDescCandidate,
      ebayValue: liveConditionDescription,
      ebayCondition: liveCondUpper,
      outpostHash: hasConditionDescription
        ? await sha256Hex(normalizeConditionDescriptionForSnapshot(nextConditionDescription))
        : outpostCondHash,
      nonPersistentMeta: npCtx.nonPersistentMeta,
      dismissedMeta: npCtx.dismissedMeta,
      verifiedNonPersistentAudit: npCtx.verifiedAudit
    });
    if (condDescNonPersistent.isNonPersistent) {
      knownNonPersistence.push({
        field: 'condition_description',
        reason: condDescNonPersistent.reason,
        source: condDescNonPersistent.source,
        ebay_condition: liveCondUpper || null,
        non_persistence_reported_once: true,
        requires_owner_decision: 'O5',
        message: condDescNonPersistent.reason === 'missing_condition_enum'
          ? 'Known non-persistence: category/item has no eBay condition enum, so condition_description is not persisted by eBay (O5 decision pending).'
          : (condDescNonPersistent.reason === 'unsupported_condition_enum'
            ? `Known non-persistence: eBay condition ${liveCondUpper} does not persist condition_description (O5 decision pending).`
            : (condDescNonPersistent.reason === 'dismissed_until_outpost_change'
              ? 'Known non-persistence: condition_description dismissed until the Outpost value changes (O5 decision pending).'
              : 'Known non-persistence: prior write verified EBAY_WRITE_NOT_PERSISTED for this condition_description value (O5 decision pending).'))
      });
      if (isImplicitCompare && patch.condition_description === undefined) {
        conditionDescriptionChanged = false;
      }
    }
  }

  const blankOverwriteWarningsByField = {};
  const addBlankOverwrite = (fieldName, label) => {
    const warn = {
      code: 'BLANK_OVERWRITE',
      severity: 'warning',
      field: fieldName,
      message: `Blank-overwrite guard: Outpost ${label} is blank while eBay has a non-blank value. Unchecked by default to prevent erasing live eBay data.`
    };
    blankOverwriteWarningsByField[fieldName] = warn;
    warnings.push(warn);
    allRiskFlags.push(warn);
  };

  if (isBlankSyncFieldValue('title', hasTitle ? requestedTitle : outpostState.title) && !isBlankSyncFieldValue('title', liveTitle)) {
    addBlankOverwrite('title', 'Title');
  }
  if (isBlankSyncFieldValue('description', (hasDescription || hasDescriptionReplace) ? nextDescription : outpostState.description) && !isBlankSyncFieldValue('description', liveDescription)) {
    addBlankOverwrite('description', 'Description');
  }
  // condition_description has one treatment (known non-persistence plain note): it never raises a
  // BLANK_OVERWRITE warning. A blank Outpost value is still never default-selected.
  const condDescBlankOutpost = isBlankSyncFieldValue('condition_description', hasConditionDescription ? nextConditionDescription : outpostState.condition_description) && !isBlankSyncFieldValue('condition_description', liveConditionDescription);
  if (condDescBlankOutpost) {
    warnings.push({
      code: 'CONDITION_DESCRIPTION_KNOWN_NON_PERSISTENCE',
      severity: 'info',
      field: 'condition_description',
      message: CONDITION_DESCRIPTION_TREATMENT.note
    });
  }
  if (isBlankSyncFieldValue('aspects', (hasAspects || placeholderBrandRemovals.length > 0 || semRemovalRes.semantic_removals.length > 0) ? mergedAspects : outpostState.aspects) && !isBlankSyncFieldValue('aspects', liveAspects)) {
    addBlankOverwrite('aspects', 'Item Specifics');
  }

  // Push blank-overwrite guard into titleRisk
  if (blankOverwriteWarningsByField.title) {
    titleDiff.risk_flags = [...(titleDiff.risk_flags || []), blankOverwriteWarningsByField.title];
    titleDiff.default_selected = false;
  }
  if (blankOverwriteWarningsByField.description) {
    const existingDescField = fields.find(f => f.field === 'description');
    if (existingDescField) {
      existingDescField.risk_flags = [...(existingDescField.risk_flags || []), blankOverwriteWarningsByField.description];
      existingDescField.default_selected = false;
    }
  }
  if (conditionDescriptionTruncated) {
    warnings.push({
      code: 'CONDITION_DESCRIPTION_TRUNCATED',
      message: `Condition Description exceeds eBay's ${CONDITION_DESCRIPTION_MAX_CHARS}-character limit (${rawCondDescNext.length} chars) and will be capped at ${CONDITION_DESCRIPTION_MAX_CHARS} chars on push.`
    });
  }
  if (conditionDescriptionChanged && nextConditionDescription && isConditionDescriptionUnsupported(liveCondUpper)) {
    if (liveCondUpper === 'NEW') {
      warnings.push({
        code: 'CONDITION_DESCRIPTION_NEW_IGNORED',
        message: 'eBay does not allow Condition Description on items listed as NEW; eBay may ignore this field.'
      });
    } else if (!liveCondUpper) {
      warnings.push({
        code: 'CONDITION_DESCRIPTION_CONDITION_MISSING',
        message: 'eBay returned no condition enum for this inventory item/category; eBay Sell Inventory API may silently drop conditionDescription on write.'
      });
    } else {
      warnings.push({
        code: 'CONDITION_DESCRIPTION_UNSUPPORTED_BY_CONDITION',
        message: `eBay does not allow Condition Description on items listed as ${liveCondUpper}; eBay may silently drop this field.`
      });
    }
  }
  const condDescRawDiffers = snapshotValuesDiffer('condition_description', outpostState.condition_description, liveConditionDescription);
  const condSealedUnsupported = conditionDescriptionChanged && containsUnsupportedSealedClaim(nextConditionDescription, sealedPushCtx);
  if (condSealedUnsupported) {
    warnings.push({
      code: 'SEALED_CLAIM_UNSUPPORTED',
      severity: 'warning',
      field: 'condition_description',
      message: 'Unsupported "sealed" claim in condition description without New condition and unbroken packaging evidence. Defaulted unchecked.'
    });
  }
  if (hasConditionDescription || condDescRawDiffers) {
    const condDescRisk = condDescBlankOutpost
      ? [{
        code: 'CONDITION_DESCRIPTION_KNOWN_NON_PERSISTENCE',
        severity: 'info',
        field: 'condition_description',
        message: CONDITION_DESCRIPTION_TREATMENT.note
      }]
      : [];
    if (condSealedUnsupported) {
      condDescRisk.push({
        code: 'SEALED_CLAIM_UNSUPPORTED',
        severity: 'warning',
        field: 'condition_description',
        message: 'Unsupported "sealed" claim in condition description without New condition and unbroken packaging evidence.'
      });
    }
    const suppressCondDescSelect = condDescBlankOutpost || condDescNonPersistent.isNonPersistent || condSealedUnsupported;
    const condDescField = makeDiffField({
      field: 'condition_description',
      outpost_value: hasConditionDescription ? nextConditionDescription : outpostState.condition_description,
      ebay_value: liveConditionDescription,
      proposed_value: conditionDescriptionChanged ? nextConditionDescription : liveConditionDescription,
      winning_side: conditionDescriptionChanged ? 'outpost' : 'none',
      direction: 'push',
      risk_flags: condDescRisk,
      default_selected: conditionDescriptionChanged && !suppressCondDescSelect && (!explicitSelectedSet || explicitSelectedSet.has('condition_description')),
      meta: {
        from_length: liveConditionDescription.length,
        to_length: nextConditionDescription.length,
        raw_length: rawCondDescNext.length,
        truncated: conditionDescriptionTruncated,
        max_length: CONDITION_DESCRIPTION_MAX_CHARS,
        known_non_persistence: condDescNonPersistent.isNonPersistent,
        non_persistence_reason: condDescNonPersistent.reason,
        non_persistence_source: condDescNonPersistent.source,
        non_persistence_reported_once: condDescNonPersistent.isNonPersistent,
        requires_owner_decision: condDescNonPersistent.isNonPersistent ? 'O5' : null
      }
    });
    condDescField.condition_description_note = CONDITION_DESCRIPTION_TREATMENT.note;
    if (condDescNonPersistent.isNonPersistent) {
      condDescField.known_non_persistence = true;
      condDescField.condition_description_excluded = true;
      condDescField.changed = false;
      condDescField.default_selected = false;
    }
    if ((isImplicitCompare || condDescNonPersistent.isNonPersistent) && !conditionDescriptionChanged) {
      condDescField.changed = false;
    }
    fields.push(condDescField);
  }

  // AI-008 Issue 7: Detect combobox-corrupted aspect values (e.g. MikeSingletary, MoisesBallesteros, TumblerHugger)
  const corruptAspects = [];
  for (const [aName, aVal] of Object.entries(mergedAspects || {})) {
    const kLow = String(aName || '').trim().toLowerCase();
    const recVal = (kLow === 'player' || kLow === 'player/athlete' || kLow === 'athlete' || kLow === 'signer')
      ? String(item?.athlete_person || attrsParsed.value?.athlete_person || '')
      : ((kLow === 'color' || kLow === 'colour')
        ? String(attrsParsed.value?.color || item?.color || '')
        : ((kLow === 'brand')
          ? String(attrsParsed.value?.brand || item?.brand || '')
          : ((kLow === 'team' || kLow === 'band' || kLow === 'franchise')
            ? String(attrsParsed.value?.team_or_band || item?.team_or_band || '')
            : '')));
    const hits = detectAspectValueCorruption(aName, aVal, { recordValue: recVal });
    if (hits.length > 0) corruptAspects.push(...hits);
  }
  if (corruptAspects.length > 0) {
    warnings.push({
      code: 'ASPECT_VALUE_CORRUPT',
      severity: 'warning',
      field: 'aspects',
      corrupt_aspects: corruptAspects,
      message: `Corrupt aspect value(s) detected: ${corruptAspects.map(c => `${c.aspect}="${c.value}" -> "${c.suggested_fix}"`).join('; ')}. Repair before pushing aspects.`
    });
  }

  // Aspects
  const hasBlockingAspectWarning = aspectSemanticCheck.hasWarnings ||
    corruptAspects.length > 0 ||
    warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY' || w.code === 'PLACEHOLDER_GENRE_ASPECT') ||
    Boolean(blankOverwriteWarningsByField.aspects);
  if (blankOverwriteWarningsByField.aspects) {
    aspectsRiskFlags.push(blankOverwriteWarningsByField.aspects);
  }
  const aspectsField = makeDiffField({
    field: 'aspects',
    outpost_value: (hasAspects || placeholderBrandRemovals.length > 0 || semRemovalRes.semantic_removals.length > 0) ? mergedAspects : outpostState.aspects,
    ebay_value: liveAspects,
    proposed_value: aspectsChanged ? mergedAspects : liveAspects,
    winning_side: aspectsChanged ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: aspectsRiskFlags,
    default_selected: aspectsChanged && !hasBlockingAspectWarning && (!explicitSelectedSet || explicitSelectedSet.has('aspects')),
    meta: {
      ...aspectsDiff,
      placeholder_brand_removals: placeholderBrandRemovals,
      semantic_removals: semRemovalRes.semantic_removals,
      corrupt_aspects: corruptAspects,
      ebay_only_aspects: ebayOnlyAspectKeys,
      cert_aspect_locked: certAspectLockedKeys,
      semantic_warnings: aspectSemanticCheck.warnings.filter(w => w.severity === 'warning')
    }
  });
  if (isImplicitCompare && !aspectsChanged) aspectsField.changed = false;
  fields.push(aspectsField);
  if (aspectsRiskFlags.length > 0) allRiskFlags.push(...aspectsRiskFlags);

  // Push-protected fields (always visible in diff; default UNCHECKED unless explicitly passed in selectedFields or patch)
  const priceDiffers = hasPrice && (isImplicitCompare
    ? snapshotValuesDiffer('current_list_price', requestedPrice, ebayState.current_list_price)
    : !valuesEqual(requestedPrice, ebayState.current_list_price));
  const priceRisk = evaluateFieldRiskFlags('current_list_price', {
    outpostValue: hasPrice ? requestedPrice : outpostState.current_list_price,
    ebayValue: ebayState.current_list_price,
    proposedValue: requestedPrice,
    effectiveFloor
  });
  allRiskFlags.push(...priceRisk);
  fields.push(makeDiffField({
    field: 'current_list_price',
    outpost_value: hasPrice ? requestedPrice : outpostState.current_list_price,
    ebay_value: ebayState.current_list_price,
    proposed_value: priceDiffers ? requestedPrice : ebayState.current_list_price,
    winning_side: priceDiffers ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: priceRisk,
    isChanged: Boolean(priceDiffers),
    default_selected: Boolean(priceDiffers && (explicitSelectedSet ? explicitSelectedSet.has('current_list_price') : patch.current_list_price !== undefined))
  }));

  const qtyDiffers = hasQuantity && (isImplicitCompare
    ? snapshotValuesDiffer('quantity', requestedQty, ebayState.quantity)
    : !valuesEqual(requestedQty, ebayState.quantity));
  const qtyRisk = evaluateFieldRiskFlags('quantity', {
    outpostValue: hasQuantity ? requestedQty : outpostState.quantity,
    ebayValue: ebayState.quantity,
    proposedValue: requestedQty
  });
  allRiskFlags.push(...qtyRisk);
  fields.push(makeDiffField({
    field: 'quantity',
    outpost_value: hasQuantity ? requestedQty : outpostState.quantity,
    ebay_value: ebayState.quantity,
    proposed_value: qtyDiffers ? requestedQty : ebayState.quantity,
    winning_side: qtyDiffers ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: qtyRisk,
    isChanged: Boolean(qtyDiffers),
    default_selected: Boolean(qtyDiffers && (explicitSelectedSet ? explicitSelectedSet.has('quantity') : patch.quantity !== undefined))
  }));

  fields.push(makeDiffField({
    field: 'buyer_shipping_cost',
    outpost_value: outpostState.buyer_shipping_cost,
    ebay_value: ebayState.buyer_shipping_cost,
    proposed_value: ebayState.buyer_shipping_cost,
    winning_side: 'none',
    direction: 'push',
    isChanged: false,
    default_selected: false
  }));

  const photosDiffers = hasPhotos && (isImplicitCompare
    ? snapshotValuesDiffer('image_urls', requestedPhotos, ebayState.image_urls)
    : !valuesEqualNormalized('image_urls', requestedPhotos, ebayState.image_urls));
  const photoRisk = photosDiffers ? evaluateFieldRiskFlags('image_urls', {
    outpostValue: hasPhotos ? requestedPhotos : outpostState.image_urls,
    ebayValue: ebayState.image_urls,
    proposedValue: requestedPhotos
  }) : [];
  allRiskFlags.push(...photoRisk);
  fields.push(makeDiffField({
    field: 'image_urls',
    outpost_value: hasPhotos ? requestedPhotos : outpostState.image_urls,
    ebay_value: ebayState.image_urls,
    proposed_value: photosDiffers ? requestedPhotos : ebayState.image_urls,
    winning_side: photosDiffers ? 'outpost' : 'none',
    direction: 'push',
    risk_flags: photoRisk,
    isChanged: Boolean(photosDiffers),
    default_selected: Boolean(photosDiffers && (explicitSelectedSet ? explicitSelectedSet.has('image_urls') : patch.image_urls !== undefined))
  }));

  // Non-mutating cert identity warning: cert_number is never a pushable field here.
  if (certMismatch) {
    warnings.push({ ...certMismatch });
    allRiskFlags.push({ ...certMismatch });
  }

  const changedFields = fields.filter(f => f.changed);
  const selectedForApply = changedFields.filter(f => f.default_selected).map(f => f.field);

  const unchangedProtectedNames = ['price', 'quantity', 'shipping', 'photos'].filter(label => {
    const keyMap = { price: 'current_list_price', quantity: 'quantity', shipping: 'buyer_shipping_cost', photos: 'image_urls' };
    return !selectedForApply.includes(keyMap[label]);
  });

  const formattedProtected = unchangedProtectedNames.length > 0
    ? unchangedProtectedNames.map((n, i) => i === 0 ? n[0].toUpperCase() + n.slice(1) : n)
      .join(', ')
      .replace(/, ([^,]+)$/, ', and $1')
    : null;

  const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);

  const tokenSelectedFields = canonicalSelected !== null && canonicalSelected.length > 0
    ? canonicalSelected
    : (canonicalizeSelectedFields(selectedForApply) || []);

  const effectiveExplicitPatch = (hasAspects && patch.aspects === undefined && aspectsInput)
    ? { ...patch, aspects: aspectsInput }
    : patch;

  const canonicalPatch = canonicalSelected !== null && canonicalSelected.length > 0
    ? resolveCanonicalPushPatch({ selectedFields: canonicalSelected, explicitPatch: effectiveExplicitPatch, outpostState })
    : (!isImplicitCompare
      ? resolveCanonicalPushPatch({ selectedFields: null, explicitPatch: effectiveExplicitPatch, outpostState })
      : resolveCanonicalPushPatch({ selectedFields: selectedForApply, explicitPatch: {}, outpostState }));

  const payloadHash = await sha256Hex({
    direction: 'push',
    item_id: item.id,
    patch: normalizePatchForHash(canonicalPatch)
  });

  const previewToken = await createPreviewToken(env, {
    item_id: item.id,
    user_id: userId,
    actor,
    direction: 'push',
    operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
    payload_hash: payloadHash,
    selected_fields: tokenSelectedFields,
    outpost_hash: outpostHash,
    ebay_hash: ebayHash
  });

  const confirmSummary = buildConfirmSummary({
    operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
    listingId: ebayState.ebay_listing_id || item.ebay_listing_id,
    changedFields: selectedForApply,
    availableChangedCount: changedFields.length,
    unchangedProtected: formattedProtected ? [formattedProtected] : []
  });

  // Legacy revise-item compatible diff object
  const reviseDiff = {
    title: { from: liveTitle, to: hasTitle ? requestedTitle : liveTitle },
    condition: {
      from: liveCondition,
      to: conditionChanged ? requestedCondition : liveCondition,
      changed: conditionChanged
    },
    description: {
      from_length: liveDescription.length,
      to_length: nextDescription.length,
      changed: descriptionChanged,
      inventory_description_skipped: inventoryDescriptionSkipped
    },
    aspects: aspectsDiff,
    inventory_weight_dropped: inventoryWeightDropped
  };

  const knownNonPersistentFieldSet = new Set(knownNonPersistence.map(k => k.field));
  const safeAdditions = [
    ...aspectsDiff.added.map(k => ({ field: 'aspects', aspect: k })),
    ...changedFields
      .filter(f => f.default_selected && f.field !== 'aspects' && !knownNonPersistentFieldSet.has(f.field) && !(f.risk_flags || []).some(r => r.severity === 'warning'))
      .map(f => ({ field: f.field }))
  ];
  const placeholderRemovals = [
    ...placeholderBrandRemovals.map(k => ({ field: 'aspects', aspect: k, reason: 'placeholder_brand' })),
    ...(warnings.some(w => w.code === 'PLACEHOLDER_BRAND_REMOVED') ? [{ field: 'description', aspect: 'Brand', reason: 'placeholder_brand' }] : [])
  ];
  const reviewWarnings = warnings.filter(w =>
    w.severity === 'warning' ||
    w.severity === 'blocking' ||
    w.code === 'BRAND_REQUIRED_BY_CATEGORY' ||
    w.code === 'PLACEHOLDER_GENRE_ASPECT' ||
    w.code === 'SEMANTIC_SPORT_POLLUTION' ||
    w.code === 'SEMANTIC_TEAM_POLLUTION' ||
    w.code === 'BLANK_OVERWRITE' ||
    w.code === 'CERT_PRESENT_PLACEHOLDER_COPY' ||
    w.code === 'DESCRIPTION_MATERIAL_DOWNGRADE' ||
    w.code === 'SEALED_CLAIM_UNSUPPORTED'
  );

  const syncMeta = await computePreviewSyncMetadata({
    db: env?.DB,
    userId,
    item,
    outpostState,
    ebayState,
    liveOffer,
    liveInventory,
    snapshotRow
  });
  for (const f of fields) {
    f.sync_status = resolveFieldSyncStatusEntry(f.field, f.changed, syncMeta.field_sync_status, syncMeta.baseline_present);
    if (!Object.prototype.hasOwnProperty.call(syncMeta.field_sync_status, f.field)) {
      syncMeta.field_sync_status[f.field] = f.sync_status;
    }
  }

  // eBay holding extra aspect keys is never an "Outpost newer" or "In sync" Item Specifics
  // badge: a push merges into live aspects and does not delete live-only keys.
  if (ebayOnlyAspectKeys.length > 0) {
    syncMeta.field_sync_status.aspects = 'differs';
    const aspectsPushField = fields.find(f => f.field === 'aspects');
    if (aspectsPushField) aspectsPushField.sync_status = 'differs';
  }

  // Canonical field model: one source of truth for the push preview, the pull diff, and badges.
  const synthesizedAspects = describeSynthesizedAspects({
    ebayAspects: ebayState.aspects || {},
    outpostAspects: attrsParsed.value?.ebay_aspects && typeof attrsParsed.value.ebay_aspects === 'object'
      ? attrsParsed.value.ebay_aspects
      : (outpostState.aspects || {}),
    direction: 'push'
  });
  const canonical = buildCanonicalComparison({
    fields,
    direction: 'push',
    fieldSyncStatus: syncMeta.field_sync_status
  });
  for (const nf of canonical.not_compared) {
    syncMeta.field_sync_status[nf.field] = 'not_compared';
  }

  return {
    success: true,
    operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
    direction: 'push',
    item_id: item.id,
    sku: item.sku || null,
    title: item.item_name || null,
    ebay_listing_id: ebayState.ebay_listing_id || item.ebay_listing_id || null,
    ebay_offer_id: ebayState.ebay_offer_id || item.ebay_offer_id || null,
    ebay_inventory_sku: ebayState.ebay_inventory_sku || item.ebay_inventory_sku || null,
    actor,
    preview_token: previewToken,
    payload_hash: payloadHash,
    outpost_hash: outpostHash,
    ebay_hash: ebayHash,
    confirm_summary: confirmSummary,
    blocked_by_duplicate: dupCheck.blocked,
    duplicate_conflicts: dupCheck.conflicts,
    blocked_by_guard: blockedByGuard,
    push_blocked_reason: pushBlockedReason,
    risk_flags: allRiskFlags,
    fields,
    changed_fields: changedFields,
    unchanged_fields: fields.filter(f => !f.changed),
    selected_fields_default: selectedForApply,
    changed_count: changedFields.length,
    selected_count: selectedForApply.length,
    proposed_patch: Object.keys(canonicalPatch).length > 0 ? canonicalPatch : null,
    revise_diff: reviseDiff,
    description_matches: descriptionMatches,
    warnings,
    classification: {
      safe_additions: safeAdditions,
      placeholder_removals: placeholderRemovals,
      semantic_removals: semRemovalRes.semantic_removals,
      known_non_persistence: knownNonPersistence,
      warnings: reviewWarnings
    },
    aspects_merged: (hasAspects || placeholderBrandRemovals.length > 0 || semRemovalRes.semantic_removals.length > 0) ? mergedAspects : null,
    inventory_description_skipped: inventoryDescriptionSkipped,
    inventory_weight_dropped: inventoryWeightDropped,
    no_changes: changedFields.length === 0,
    field_sync_status: syncMeta.field_sync_status,
    baseline_present: syncMeta.baseline_present,
    ebay_offer_metadata: syncMeta.ebay_offer_metadata,
    canonical,
    synthesized_aspects: synthesizedAspects,
    cert_mismatch: certMismatch,
    conflicts: certMismatch ? [{ ...certMismatch }] : [],
    condition_description_note: CONDITION_DESCRIPTION_TREATMENT.note
  };
}

/**
 * Uniform diff shape for local-only operations (bulk-update, reprice-apply, PUT /items/:id).
 */
export function buildLocalDiff(beforeObj = {}, afterObj = {}, fields = null, direction = 'local_only') {
  const keys = Array.isArray(fields) && fields.length > 0
    ? fields
    : Array.from(new Set([...Object.keys(beforeObj || {}), ...Object.keys(afterObj || {})]));
  const result = [];
  for (const field of keys) {
    const beforeVal = beforeObj?.[field] ?? null;
    const afterVal = afterObj?.[field] ?? null;
    const changed = !valuesEqual(beforeVal, afterVal);
    result.push({
      field,
      label: field.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      ownership: 'outpost_only',
      outpost_value: beforeVal,
      ebay_value: null,
      proposed_value: afterVal,
      winning_side: changed ? 'outpost' : 'none',
      changed,
      default_selected: changed,
      protected: false,
      risk_flags: [],
      conflict: false
    });
  }
  return result;
}

/**
 * Executes a guarded push to eBay with:
 *   1. Re-fetch live eBay + verify preview token (never trust preview alone)
 *   2. Intent audit record BEFORE external eBay write
 *   3. Selective Inventory API write (publishOffer is never called)
 *   4. Post-write read-back & listing ID invariant check
 *   5. Atomic D1 update + Outcome audit record
 */
export async function executePushWrite({
  env,
  userId,
  actor,
  item,
  accessToken,
  liveInventory,
  liveOffer,
  ebayListingId,
  ebayOfferId,
  ebayInventorySku,
  selectedFields,
  patch,
  previewToken,
  payloadHash,
  idempotencyKey = null,
  route = '/api/ebay/revise-item',
  operation = SYNC_OPERATIONS.PUSH_TO_EBAY,
  undoOf = null,
  descriptionMatches = [],
  warnings = [],
  aiSourcedFields = [],
  forceSkipTokenVerify = false,
  browseLiveDescription = null
}) {
  const operationId = createOperationId(operation === SYNC_OPERATIONS.UNDO ? 'undo' : 'push');
  const canonSelectedFields = canonicalizeSelectedFields(selectedFields) || [];
  const attrsParsed = parseAttributesObject(item.attributes);
  const outpostState = buildOutpostComparableState(item, attrsParsed.value);
  const ebayState = buildEbayComparableState(liveInventory, liveOffer, null, {
    browseLiveDescription,
    listingId: ebayListingId || item?.ebay_listing_id
  });

  // Re-verify live token unless caller is an internal already-verified flow (never HTTP bypass)
  if (!forceSkipTokenVerify) {
    const { outpostHash, ebayHash } = await computeSideHashes(outpostState, ebayState);
    const verified = await verifyPreviewToken(env, previewToken, {
      user_id: userId,
      item_id: item.id,
      actor,
      direction: 'push',
      operation: operation === SYNC_OPERATIONS.UNDO ? SYNC_OPERATIONS.UNDO : SYNC_OPERATIONS.PUSH_TO_EBAY,
      payload_hash: payloadHash,
      selected_fields: canonSelectedFields,
      outpost_hash: outpostHash,
      ebay_hash: ebayHash
    });
    if (!verified.ok) {
      return {
        ok: false,
        httpStatus: verified.code === 'PREVIEW_TOKEN_MISSING' ? 400 : 409,
        code: verified.code,
        mismatch_component: verified.mismatch_component || null,
        error: verified.error
      };
    }
  }

  // Compute exact before/after per changed selected field
  const liveTitle = String(liveInventory?.product?.title || '').trim();
  const liveDescription = String(ebayState.description || '');
  const liveAspects = liveInventory?.product?.aspects &&
    typeof liveInventory.product.aspects === 'object' &&
    !Array.isArray(liveInventory.product.aspects)
    ? liveInventory.product.aspects
    : {};

  const titleChanged = canonSelectedFields.includes('title') && patch.title !== undefined && String(patch.title).trim() !== liveTitle;
  const liveSubtitle = String(liveInventory?.product?.subtitle || '').trim();
  const nextSubtitle = patch.subtitle !== undefined ? String(patch.subtitle == null ? '' : patch.subtitle).trim() : liveSubtitle;
  const subtitleChanged = canonSelectedFields.includes('subtitle') && patch.subtitle !== undefined && nextSubtitle !== liveSubtitle;
  const liveConditionEnum = String(liveInventory?.condition || '').trim().toUpperCase() || null;
  const nextConditionEnum = patch.condition !== undefined
    ? resolveInventoryConditionEnum(null, String(patch.condition).trim())
    : liveConditionEnum;
  const conditionChanged = canonSelectedFields.includes('condition') &&
    patch.condition !== undefined &&
    !valuesEqualNormalized('condition', nextConditionEnum, liveConditionEnum);
  const liveConditionDescription = String(liveInventory?.conditionDescription || '').trim();
  const rawNextCondDesc = patch.condition_description !== undefined ? String(patch.condition_description).trim() : liveConditionDescription;
  const nextConditionDescription = rawNextCondDesc.length > CONDITION_DESCRIPTION_MAX_CHARS
    ? rawNextCondDesc.slice(0, CONDITION_DESCRIPTION_MAX_CHARS)
    : rawNextCondDesc;
  const conditionDescriptionChanged = canonSelectedFields.includes('condition_description') &&
    patch.condition_description !== undefined &&
    snapshotValuesDiffer('condition_description', nextConditionDescription, liveConditionDescription);
  let nextDescription = liveDescription;
  if (canonSelectedFields.includes('description')) {
    if (patch.description !== undefined) {
      const brandCleaned = stripPlaceholderBrandFromDescription(
        String(patch.description),
        resolveEffectiveItemBrand(item, attrsParsed.value)
      );
      nextDescription = sanitizeEbayDescription(brandCleaned.cleaned);
    } else if (Array.isArray(patch.description_replace)) {
      nextDescription = sanitizeEbayDescription(applyDescriptionReplace(liveDescription, patch.description_replace).nextDescription);
    }
  }
  const descriptionChanged = canonSelectedFields.includes('description') &&
    snapshotValuesDiffer('description', nextDescription, liveDescription);
  if (descriptionChanged && nextDescription.length === 0) {
    return { ok: false, httpStatus: 400, code: 'VALIDATION_ERROR', error: 'description must be at least 1 character' };
  }
  if (descriptionChanged && nextDescription.length > OFFER_DESCRIPTION_MAX_CHARS) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'VALIDATION_ERROR',
      error: `description must be at most ${OFFER_DESCRIPTION_MAX_CHARS} characters`
    };
  }
  const inventoryDescriptionSkipped = descriptionChanged && nextDescription.length > INVENTORY_DESCRIPTION_MAX_CHARS;
  const liveWeight = liveInventory?.packageWeightAndSize?.weight;
  const inventoryWeightDropped = Boolean(liveWeight) && !(Number(liveWeight.value) > 0);

  let mergedAspects = { ...liveAspects };
  let aspectsChanged = false;
  if (canonSelectedFields.includes('aspects')) {
    if (patch._replaceAspectsExact === true && patch.aspects) {
      // Used strictly by guarded undo to restore the exact prior aspects object
      mergedAspects = patch.aspects;
    } else if (patch.aspects) {
      const sanitizedPushAspects = stripPlaceholderBrandFromAspects(patch.aspects).aspects;
      // Cert identity is never mutated: keep the live cert aspect when the two sides disagree.
      const execCertMismatch = buildCertMismatchNotice({ outpostState, ebayState });
      const certSafePushAspects = execCertMismatch
        ? stripCertNumberAspects(sanitizedPushAspects)
        : sanitizedPushAspects;
      mergedAspects = mergeAspects(liveAspects, certSafePushAspects).mergedAspects;
    }
    if (patch._replaceAspectsExact !== true) {
      if (!isBrandRequiredByCategory(item, attrsParsed.value)) {
        for (const k of Object.keys(mergedAspects)) {
          if (k.trim().toLowerCase() !== 'brand') continue;
          const vals = (Array.isArray(mergedAspects[k]) ? mergedAspects[k] : [mergedAspects[k]])
            .map(v => String(v == null ? '' : v).trim())
            .filter(Boolean);
          if (vals.length > 0 && vals.every(v => !cleanBrandValue(v))) {
            delete mergedAspects[k];
          }
        }
      }
      const semRemovalExec = classifySemanticAspectRemovals({
        liveAspects: mergedAspects,
        outpostAspects: outpostState.aspects || {},
        item,
        attrs: attrsParsed.value
      });
      if (semRemovalExec.semantic_removals.length > 0) {
        mergedAspects = semRemovalExec.cleanedAspects;
      }
    }
    aspectsChanged = snapshotValuesDiffer('aspects', mergedAspects, liveAspects);
  }

  const priceChanged = canonSelectedFields.includes('current_list_price') &&
    patch.current_list_price !== undefined &&
    !valuesEqual(Number(patch.current_list_price), ebayState.current_list_price);
  const qtyChanged = canonSelectedFields.includes('quantity') &&
    patch.quantity !== undefined &&
    !valuesEqual(Number(patch.quantity), ebayState.quantity);
  const photosChanged = canonSelectedFields.includes('image_urls') &&
    Array.isArray(patch.image_urls) &&
    !valuesEqual(patch.image_urls, ebayState.image_urls);

  const changes = [];
  if (titleChanged) changes.push({ field: 'title', before: liveTitle, after: String(patch.title).trim() });
  if (subtitleChanged) changes.push({ field: 'subtitle', before: liveSubtitle, after: nextSubtitle });
  if (conditionChanged) changes.push({ field: 'condition', before: liveConditionEnum, after: nextConditionEnum });
  if (descriptionChanged) changes.push({ field: 'description', before: liveDescription, after: nextDescription });
  if (conditionDescriptionChanged) changes.push({ field: 'condition_description', before: liveConditionDescription, after: nextConditionDescription });
  if (aspectsChanged) {
    // Store only changed aspect keys so undo checks and restores individual keys cleanly
    const aspectBefore = {};
    const aspectAfter = {};
    const allKeys = new Set([...Object.keys(liveAspects), ...Object.keys(mergedAspects)]);
    for (const k of allKeys) {
      if (JSON.stringify(liveAspects[k]) !== JSON.stringify(mergedAspects[k])) {
        aspectBefore[k] = Object.prototype.hasOwnProperty.call(liveAspects, k) ? liveAspects[k] : null;
        aspectAfter[k] = Object.prototype.hasOwnProperty.call(mergedAspects, k) ? mergedAspects[k] : null;
      }
    }
    changes.push({ field: 'aspects', before: aspectBefore, after: aspectAfter });
  }
  if (priceChanged) changes.push({ field: 'current_list_price', before: ebayState.current_list_price, after: Number(patch.current_list_price) });
  if (qtyChanged) changes.push({ field: 'quantity', before: ebayState.quantity, after: Number(patch.quantity) });
  if (photosChanged) changes.push({ field: 'image_urls', before: ebayState.image_urls, after: patch.image_urls });

  if (changes.length === 0) {
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'single',
      user_id: userId,
      item,
      actor,
      operation,
      direction: 'outpost_to_ebay',
      route,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      payload_hash: payloadHash,
      changes: [],
      result: 'no_changes',
      reversible: false,
      irreversible_reason: 'No fields changed',
      undo_of: undoOf
    });
    const convergedUpdates = [];
    for (const field of canonSelectedFields) {
      if (!SNAPSHOT_FIELDS.includes(field)) continue;
      if (!snapshotValuesDiffer(field, outpostState[field], ebayState[field])) {
        convergedUpdates.push({
          field,
          outpostValue: outpostState[field],
          ebayValue: ebayState[field]
        });
      }
    }
    if (convergedUpdates.length > 0) {
      await advanceBaselineSafe(
        env.DB,
        userId,
        {
          ...item,
          ebay_listing_id: ebayListingId || item.ebay_listing_id,
          ebay_inventory_sku: ebayInventorySku || item.ebay_inventory_sku
        },
        convergedUpdates,
        operationId,
        ebayState._fetch_meta || null
      );
    }
    return {
      ok: true,
      operation_id: operationId,
      no_changes: true,
      changed: [],
      changes: [],
      d1_updated: false,
      inventory: liveInventory,
      offer: liveOffer,
      warnings
    };
  }

  // 1. Audit INTENT BEFORE any external eBay write!
  await writeSyncAudit(env, {
    operation_id: operationId,
    phase: 'intent',
    user_id: userId,
    item,
    actor,
    operation,
    direction: 'outpost_to_ebay',
    route,
    ebay_listing_id: ebayListingId,
    ebay_offer_id: ebayOfferId,
    ebay_inventory_sku: ebayInventorySku,
    preview_token: previewToken || null,
    idempotency_key: idempotencyKey,
    payload_hash: payloadHash,
    changes,
    result: 'pending',
    reversible: false,
    irreversible_reason: 'Pending eBay confirmation',
    undo_of: undoOf
  });

  // 2. Build selective Inventory + Offer payloads (never call publishOffer!)
  const needInventoryWrite = titleChanged || subtitleChanged || conditionChanged || conditionDescriptionChanged || (descriptionChanged && !inventoryDescriptionSkipped) || aspectsChanged || qtyChanged || photosChanged || descriptionChanged;
  const needOfferWrite = descriptionChanged || priceChanged || qtyChanged;

  const mergedProduct = { ...(liveInventory.product || {}) };
  if (titleChanged) mergedProduct.title = String(patch.title).trim();
  if (subtitleChanged) {
    if (nextSubtitle) mergedProduct.subtitle = nextSubtitle;
    else delete mergedProduct.subtitle;
  }
  if (descriptionChanged) {
    if (inventoryDescriptionSkipped) delete mergedProduct.description;
    else mergedProduct.description = nextDescription;
  }
  if (aspectsChanged) mergedProduct.aspects = mergedAspects;
  if (photosChanged) mergedProduct.imageUrls = patch.image_urls;

  const inventoryPayload = { ...liveInventory, product: mergedProduct };
  delete inventoryPayload.sku;
  if (conditionDescriptionChanged) {
    if (nextConditionDescription) inventoryPayload.conditionDescription = nextConditionDescription;
    else delete inventoryPayload.conditionDescription;
  }
  if (conditionChanged) {
    inventoryPayload.condition = nextConditionEnum;
  }
  if (qtyChanged) {
    inventoryPayload.availability = {
      ...(liveInventory.availability || {}),
      shipToLocationAvailability: {
        ...(liveInventory.availability?.shipToLocationAvailability || {}),
        quantity: Number(patch.quantity)
      }
    };
  }
  if (inventoryWeightDropped) {
    inventoryPayload.packageWeightAndSize = { ...(liveInventory.packageWeightAndSize || {}) };
    delete inventoryPayload.packageWeightAndSize.weight;
  }

  const useBulkPriceQuantity = Boolean(needOfferWrite && !descriptionChanged && ebayInventorySku);
  let offerPayload = null;
  if (needOfferWrite) {
    if (!liveOffer || !ebayOfferId) {
      return {
        ok: false,
        operation_id: operationId,
        httpStatus: 409,
        code: 'EBAY_OFFER_NOT_FOUND',
        error: 'Cannot push description/price/quantity because no live eBay offer ID was found for this item.'
      };
    }
    offerPayload = { ...liveOffer };
    if (descriptionChanged) offerPayload.listingDescription = nextDescription;
    if (priceChanged) {
      offerPayload.pricingSummary = {
        ...(liveOffer.pricingSummary || {}),
        price: {
          ...(liveOffer.pricingSummary?.price || { currency: 'USD' }),
          value: Number(patch.current_list_price).toFixed(2)
        }
      };
    }
    if (qtyChanged) offerPayload.availableQuantity = Number(patch.quantity);
    for (const key of OFFER_READ_ONLY_FIELDS) delete offerPayload[key];
  }

  // 3. Execute external eBay writes in SEPARATE Inventory and Offer phases (AI-008 Issue 12)
  let inventoryWriteOk = !needInventoryWrite;
  let inventoryWriteErr = null;
  let offerWriteOk = !offerPayload;
  let offerWriteErr = null;

  if (needInventoryWrite) {
    try {
      await createOrReplaceInventoryItem(env, accessToken, ebayInventorySku, inventoryPayload);
      inventoryWriteOk = true;
    } catch (e) {
      inventoryWriteOk = false;
      inventoryWriteErr = e;
    }
  }
  if (offerPayload && inventoryWriteOk) {
    try {
      if (useBulkPriceQuantity) {
        await bulkUpdateEbayPriceQuantity(env, accessToken, {
          sku: ebayInventorySku,
          offerId: ebayOfferId,
          price: priceChanged ? Number(patch.current_list_price).toFixed(2) : null,
          availableQuantity: qtyChanged ? Number(patch.quantity) : null
        });
      } else {
        await updateOffer(env, accessToken, ebayOfferId, offerPayload);
      }
      offerWriteOk = true;
    } catch (e) {
      offerWriteOk = false;
      offerWriteErr = e;
    }
  }

  const invFieldsRequested = [];
  if (titleChanged) invFieldsRequested.push('title');
  if (subtitleChanged) invFieldsRequested.push('subtitle');
  if (conditionChanged) invFieldsRequested.push('condition');
  if (conditionDescriptionChanged) invFieldsRequested.push('condition_description');
  if (aspectsChanged) invFieldsRequested.push('aspects');
  if (photosChanged) invFieldsRequested.push('image_urls');
  if (qtyChanged) invFieldsRequested.push('quantity');
  if (descriptionChanged && !inventoryDescriptionSkipped) invFieldsRequested.push('description');
  const offerFieldsRequested = [];
  if (descriptionChanged) offerFieldsRequested.push('description');
  if (priceChanged) offerFieldsRequested.push('current_list_price');
  if (qtyChanged) offerFieldsRequested.push('quantity');

  const isRetryableStatus = (errObj) => {
    const sc = Number(errObj?.statusCode || 0);
    return Boolean(errObj?.isTimeout || sc === 429 || sc === 500 || sc === 502 || sc === 503 || sc === 504);
  };

  const failedFields = [];
  const retryGuidance = [];
  if (inventoryWriteErr) {
    const sc = Number(inventoryWriteErr?.statusCode || 0) || null;
    const retryable = isRetryableStatus(inventoryWriteErr);
    for (const f of invFieldsRequested) {
      failedFields.push({
        field: f,
        phase: 'inventory',
        code: 'EBAY_API_ERROR',
        http_status: sc,
        error: String(inventoryWriteErr?.message || 'Inventory update failed'),
        retryable
      });
      retryGuidance.push({
        field: f,
        action: sc === 429 ? 'wait_and_retry' : (retryable ? 'retry_inventory_field' : 'fix_and_retry'),
        message: sc === 429
          ? `Rate limited (HTTP 429) updating ${f} on Inventory API; wait 60s and retry failed field(s) only.`
          : `Inventory write failed for ${f}: ${String(inventoryWriteErr?.message || 'error')}. ${retryable ? 'Retry failed field(s).' : 'Correct payload before retrying.'}`
      });
    }
  }
  if (offerWriteErr) {
    const sc = Number(offerWriteErr?.statusCode || 0) || null;
    const retryable = isRetryableStatus(offerWriteErr);
    for (const f of offerFieldsRequested) {
      if (failedFields.some(ff => ff.field === f)) continue;
      failedFields.push({
        field: f,
        phase: 'offer',
        code: 'EBAY_API_ERROR',
        http_status: sc,
        error: String(offerWriteErr?.message || 'Offer update failed'),
        retryable
      });
      retryGuidance.push({
        field: f,
        action: sc === 429 ? 'wait_and_retry' : (retryable ? 'retry_offer_field' : 'fix_and_retry'),
        message: inventoryWriteOk && needInventoryWrite
          ? `Inventory updated; retry Offer update only for ${f}${sc === 429 ? ' after waiting 60s (HTTP 429)' : ''}.`
          : `Offer write failed for ${f}: ${String(offerWriteErr?.message || 'error')}. ${retryable ? 'Retry failed field(s).' : 'Correct payload before retrying.'}`
      });
    }
  }

  const anyWriteSucceeded = (needInventoryWrite && inventoryWriteOk) || (Boolean(offerPayload) && offerWriteOk);
  if (!anyWriteSucceeded && (inventoryWriteErr || offerWriteErr)) {
    const primaryErr = inventoryWriteErr || offerWriteErr;
    const ebayError = extractEbayError(primaryErr);
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'outcome',
      user_id: userId,
      item,
      actor,
      operation,
      direction: 'outpost_to_ebay',
      route,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      payload_hash: payloadHash,
      changes,
      result: 'failed',
      ebay_error: { ...ebayError, failed_fields: failedFields, retry_guidance: retryGuidance },
      reversible: false,
      irreversible_reason: 'All external eBay writes failed; nothing committed.',
      undo_of: undoOf
    }).catch(() => {});

    const statusCode = Number(primaryErr?.statusCode || 0) || null;
    let httpStatus = 502;
    if (primaryErr?.isTimeout || statusCode === 504) httpStatus = 504;
    else if (statusCode === 400 || statusCode === 409 || statusCode === 422 || statusCode === 429) httpStatus = statusCode;
    return {
      ok: false,
      status: 'failed',
      operation_id: operationId,
      httpStatus,
      code: 'EBAY_API_ERROR',
      error: String(primaryErr?.message || 'eBay API request failed'),
      ebay_http_status: statusCode,
      ebay_errors: ebayError.errors,
      applied_fields: [],
      failed_fields: failedFields,
      unpersisted_fields: [],
      per_field_status: Object.fromEntries(changes.map(c => [c.field, 'failed'])),
      retry_guidance: retryGuidance
    };
  }

  // 4. Post-write read-back & listing ID invariant check
  let readBackInventory = liveInventory;
  let readBackOffer = liveOffer;
  let readBackInvOk = false;
  let readBackOfferOk = false;
  try {
    const refreshedInv = await getInventoryItemBySku(env, accessToken, ebayInventorySku);
    if (refreshedInv && typeof refreshedInv === 'object') {
      readBackInventory = refreshedInv;
      readBackInvOk = true;
    }
    const refreshedOffers = await getInventoryOffersBySku(env, accessToken, ebayInventorySku);
    const refreshedOffer = (Array.isArray(refreshedOffers) ? refreshedOffers : [])
      .find(o => String(o?.offerId) === ebayOfferId) || null;
    if (refreshedOffer) {
      readBackOffer = refreshedOffer;
      readBackOfferOk = true;
    }
  } catch (readErr) {
    console.warn('[syncPreview] Post-write read-back failed:', readErr?.message || readErr);
  }

  const readBackListingId = String(readBackOffer?.listing?.listingId || '').trim();
  if (readBackListingId && readBackListingId !== ebayListingId) {
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'outcome',
      user_id: userId,
      item,
      actor,
      operation,
      direction: 'outpost_to_ebay',
      route,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      payload_hash: payloadHash,
      changes,
      result: 'conflict',
      reversible: false,
      irreversible_reason: `Listing ID changed unexpectedly from ${ebayListingId} to ${readBackListingId}`,
      undo_of: undoOf
    }).catch(() => {});
    return {
      ok: false,
      operation_id: operationId,
      httpStatus: 409,
      code: 'EBAY_LISTING_ID_MISMATCH',
      error: `eBay offer ${ebayOfferId} is linked to listing ${readBackListingId} after the update, expected ${ebayListingId}.`
    };
  }

  // AI-008 Issue 12: Expanded post-write read-back covering ALL 7 pushable fields
  const readBackEbayState = buildEbayComparableState(readBackInventory, readBackOffer);
  const failedFieldSet = new Set(failedFields.map(ff => ff.field));
  const unpersistedFields = [];
  const checkReadBack = (fieldName, changedFlag, okRead, proposedVal, readVal, msg) => {
    if (!changedFlag || failedFieldSet.has(fieldName) || !okRead) return;
    if (snapshotValuesDiffer(fieldName, proposedVal, readVal)) {
      unpersistedFields.push({
        field: fieldName,
        code: 'EBAY_WRITE_NOT_PERSISTED',
        proposed: proposedVal,
        read_back: readVal
      });
      warnings.push({
        code: 'EBAY_WRITE_NOT_PERSISTED',
        field: fieldName,
        severity: 'warning',
        proposed: proposedVal,
        read_back: readVal,
        message: msg
      });
      if (fieldName === 'condition_description') {
        retryGuidance.push({
          field: fieldName,
          action: 'review_o5_policy',
          message: 'eBay dropped condition_description; verify O5 policy decision before retrying.'
        });
      } else {
        retryGuidance.push({
          field: fieldName,
          action: 'retry_unpersisted_field',
          message: `Read-back mismatch for ${fieldName}; review value and retry ${fieldName} only.`
        });
      }
    }
  };
  checkReadBack('title', titleChanged, readBackInvOk, String(patch.title || '').trim(), readBackEbayState.title, 'eBay did not persist title after write (read-back value differs from proposed).');
  checkReadBack('subtitle', subtitleChanged, readBackInvOk, nextSubtitle, readBackEbayState.subtitle, 'eBay did not persist subtitle after write (read-back value differs from proposed).');
  checkReadBack('condition', conditionChanged, readBackInvOk, nextConditionEnum, readBackEbayState.condition, 'eBay did not persist condition after write (read-back value differs from proposed).');
  checkReadBack('condition_description', conditionDescriptionChanged, readBackInvOk, nextConditionDescription, readBackEbayState.condition_description, 'eBay did not persist condition_description after write (read-back value differs from proposed). Verify the category/condition supports conditionDescription.');
  checkReadBack('description', descriptionChanged, readBackOfferOk || (!inventoryDescriptionSkipped && readBackInvOk), nextDescription, readBackEbayState.description, 'eBay did not persist description after write (read-back value differs from proposed).');
  checkReadBack('aspects', aspectsChanged, readBackInvOk, mergedAspects, readBackEbayState.aspects, 'eBay did not persist aspects after write (read-back value differs from proposed).');
  checkReadBack('current_list_price', priceChanged, readBackOfferOk, Number(patch.current_list_price), readBackEbayState.current_list_price, 'eBay did not persist current_list_price after write (read-back value differs from proposed).');
  checkReadBack('quantity', qtyChanged, readBackOfferOk || readBackInvOk, Number(patch.quantity), readBackEbayState.quantity, 'eBay did not persist quantity after write (read-back value differs from proposed).');
  checkReadBack('image_urls', photosChanged, readBackInvOk, patch.image_urls, readBackEbayState.image_urls, 'eBay did not persist image_urls after write (read-back value differs from proposed).');

  const unpersistedFieldSet = new Set(unpersistedFields.map(u => u.field));
  const perFieldStatus = {};
  const appliedFields = [];
  for (const ch of changes) {
    if (failedFieldSet.has(ch.field)) {
      perFieldStatus[ch.field] = 'failed';
    } else if (unpersistedFieldSet.has(ch.field)) {
      perFieldStatus[ch.field] = 'unpersisted';
    } else {
      perFieldStatus[ch.field] = 'applied';
      appliedFields.push(ch.field);
    }
  }
  const appliedFieldSet = new Set(appliedFields);
  const titleApplied = appliedFieldSet.has('title');
  const subtitleApplied = appliedFieldSet.has('subtitle');
  const conditionApplied = appliedFieldSet.has('condition');
  const priceApplied = appliedFieldSet.has('current_list_price');
  const qtyApplied = appliedFieldSet.has('quantity');
  const descApplied = appliedFieldSet.has('description');
  const condDescApplied = conditionDescriptionChanged && !failedFieldSet.has('condition_description');
  const aspectsApplied = appliedFieldSet.has('aspects');
  const photosApplied = appliedFieldSet.has('image_urls');
  const outcomeResult = (failedFields.length > 0 || unpersistedFields.length > 0) ? 'partial' : 'applied';

  let snapshot = null;
  let snapshotError = null;
  try {
    snapshot = await fetchEbayItemSnapshot(env, { listingId: ebayListingId, userId });
  } catch (snapErr) {
    snapshot = null;
    snapshotError = snapErr?.message || 'eBay listing snapshot failed';
  }

  // 5. Commit D1 updates + OUTCOME audit row atomically in ONE env.DB.batch()!
  const readBackStatus = String(readBackOffer?.status || '').toUpperCase();
  const readBackListingStatus = String(readBackOffer?.listing?.listingStatus || '').toUpperCase();
  const listingStatusValue = (readBackStatus === 'PUBLISHED' || readBackListingStatus === 'ACTIVE') ? 'Active' : null;

  const statements = [
    env.DB.prepare(
      "UPDATE auction_items SET listing_status = COALESCE(?, listing_status), ebay_offer_synced_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND user_id = ?"
    ).bind(listingStatusValue, item.id, userId)
  ];

  if (titleApplied) {
    statements.push(
      env.DB.prepare(
        "UPDATE ebay_active_listings SET title = ?, synced_at = datetime('now') WHERE ebay_listing_id = ? AND user_id = ?"
      ).bind(String(patch.title).trim(), ebayListingId, userId)
    );
  }
  if (conditionApplied) {
    const persistedCondition = String(patch.condition || nextConditionEnum || '').trim() || null;
    statements.push(
      env.DB.prepare(
        "UPDATE auction_items SET item_condition = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(persistedCondition, item.id, userId)
    );
  }
  if (priceApplied) {
    statements.push(
      env.DB.prepare(
        "UPDATE auction_items SET current_list_price = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(Number(patch.current_list_price), item.id, userId)
    );
  }
  if (qtyApplied) {
    statements.push(
      env.DB.prepare(
        "UPDATE auction_items SET quantity = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(Number(patch.quantity), item.id, userId)
    );
  }

  const nextAttrs = { ...(attrsParsed.value || {}) };
  let attrsDirty = false;
  const pushedUrls = photosApplied
    ? (Array.isArray(patch.image_urls) ? patch.image_urls.filter(Boolean) : [])
    : [];

  if (aspectsApplied) {
    nextAttrs.ebay_aspects = mergedAspects;
    attrsDirty = true;
  }
  if (titleApplied && (route !== '/api/ebay/revise-item' || Object.prototype.hasOwnProperty.call(nextAttrs, 'ebay_title'))) {
    nextAttrs.ebay_title = String(patch.title).trim();
    attrsDirty = true;
  }
  if (subtitleApplied) {
    nextAttrs.ebay_subtitle = nextSubtitle || null;
    attrsDirty = true;
  }
  if (descApplied) {
    nextAttrs.ebay_description = nextDescription;
    attrsDirty = true;
  }
  if (condDescApplied) {
    statements.push(
      env.DB.prepare(
        "UPDATE auction_items SET condition_notes = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(nextConditionDescription || null, item.id, userId)
    );
  }
  if (photosApplied) {
    nextAttrs.image_urls = pushedUrls;
    if (pushedUrls[0]) nextAttrs.ebay_image_url = pushedUrls[0];
    attrsDirty = true;
    statements.push(
      env.DB.prepare(
        "UPDATE auction_items SET image_url = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
      ).bind(pushedUrls[0] || null, item.id, userId)
    );
  }

  if (attrsDirty) {
    if (attrsParsed.ok) {
      statements.push(
        env.DB.prepare(
          "UPDATE auction_items SET attributes = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
        ).bind(JSON.stringify(nextAttrs), item.id, userId)
      );
    } else if (aspectsChanged) {
      warnings.push({
        code: 'ATTRIBUTES_NOT_JSON',
        message: 'Existing attributes value is not a valid JSON object; ebay_aspects was not written to D1.'
      });
    }
  }

  const outcomeAuditStmt = buildAuditStatement(env.DB, {
    operation_id: operationId,
    phase: 'outcome',
    user_id: userId,
    item,
    actor,
    operation,
    direction: 'outpost_to_ebay',
    route,
    ebay_listing_id: ebayListingId,
    ebay_offer_id: ebayOfferId,
    ebay_inventory_sku: ebayInventorySku,
    preview_token: previewToken || null,
    idempotency_key: idempotencyKey,
    payload_hash: payloadHash,
    changes,
    result: outcomeResult,
    ebay_error: (failedFields.length > 0 || unpersistedFields.length > 0)
      ? {
          code: failedFields.length > 0 ? 'EBAY_PARTIAL_PUSH_APPLY' : 'EBAY_WRITE_NOT_PERSISTED',
          applied_fields: appliedFields,
          failed_fields: failedFields,
          unpersisted_fields: unpersistedFields,
          retry_guidance: retryGuidance
        }
      : null,
    reversible: true,
    undo_of: undoOf,
    notes: Array.isArray(aiSourcedFields) && aiSourcedFields.length > 0
      ? `AI-sourced fields: ${aiSourcedFields.join(', ')}`
      : null
  });
  statements.push(outcomeAuditStmt);

  let d1Updated = false;
  try {
    await env.DB.batch(statements);
    d1Updated = true;
    // Advance existing snapshot baseline strictly for the fields written in this push/undo
    const postAttrs = attrsParsed.ok && attrsDirty ? nextAttrs : attrsParsed.value;
    const postItem = {
      ...item,
      listing_status: listingStatusValue || item.listing_status,
      item_condition: conditionApplied ? (String(patch.condition || nextConditionEnum || '').trim() || null) : item.item_condition,
      condition_notes: condDescApplied ? (nextConditionDescription || null) : item.condition_notes,
      current_list_price: priceApplied ? Number(patch.current_list_price) : item.current_list_price,
      quantity: qtyApplied ? Number(patch.quantity) : item.quantity,
      image_url: photosApplied ? (pushedUrls[0] || null) : item.image_url,
      ebay_listing_id: ebayListingId || item.ebay_listing_id,
      ebay_offer_id: ebayOfferId || item.ebay_offer_id,
      ebay_inventory_sku: ebayInventorySku || item.ebay_inventory_sku,
      attributes: attrsParsed.ok && attrsDirty ? JSON.stringify(nextAttrs) : item.attributes
    };
    const postOutpostState = buildOutpostComparableState(postItem, postAttrs);
    const baselineUpdates = changes
      .filter(ch => appliedFieldSet.has(ch.field) || (ch.field === 'condition_description' && condDescApplied))
      .map(ch => {
      const fallbackVal = ch.field === 'aspects' ? mergedAspects : ch.after;
      let ebayVal = fallbackVal;
      if (['title', 'subtitle', 'condition', 'aspects', 'image_urls', 'condition_description'].includes(ch.field) && readBackInvOk) {
        ebayVal = readBackEbayState[ch.field];
      } else if (ch.field === 'description' && (readBackOfferOk || (!inventoryDescriptionSkipped && readBackInvOk))) {
        ebayVal = readBackEbayState.description;
      } else if (ch.field === 'current_list_price' && readBackOfferOk) {
        ebayVal = readBackEbayState.current_list_price;
      } else if (ch.field === 'quantity' && (readBackOfferOk || readBackInvOk)) {
        ebayVal = readBackEbayState.quantity;
      }
      return {
        field: ch.field,
        outpostValue: postOutpostState[ch.field],
        ebayValue: ebayVal
      };
    });
    if (aspectsChanged) {
      const projectedEbayState = readBackInvOk
        ? readBackEbayState
        : buildEbayComparableState(
          { ...liveInventory, product: { ...(liveInventory?.product || {}), aspects: mergedAspects } },
          liveOffer
        );
      for (const derived of ['authenticator', 'cert_number']) {
        const postDerivedEbay = projectedEbayState[derived];
        if (snapshotValuesDiffer(derived, ebayState[derived], postDerivedEbay)) {
          if (!snapshotValuesDiffer(derived, postOutpostState[derived], postDerivedEbay)) {
            baselineUpdates.push({
              field: derived,
              outpostValue: postOutpostState[derived],
              ebayValue: postDerivedEbay
            });
          } else {
            baselineUpdates.push({
              field: derived,
              ebayValue: postDerivedEbay,
              advanceOutpost: false
            });
          }
        }
      }
    }
    const markNonPersistent = unpersistedFields
      .filter(u => u?.field === 'condition_description')
      .map(u => ({
        field: u.field,
        reason: 'verified_ebay_write_not_persisted',
        source: 'ebay_readback',
        proposed: u.proposed ?? null,
        read_back: u.read_back ?? ''
      }));
    await advanceBaselineSafe(
      env.DB,
      userId,
      postItem,
      baselineUpdates,
      operationId,
      readBackEbayState._fetch_meta || null,
      markNonPersistent.length > 0 ? { markNonPersistent } : null
    );
  } catch (d1Err) {
    console.error('[syncPreview] D1 batch failed after eBay update:', d1Err);
    warnings.push({
      code: 'D1_SYNC_FAILED',
      message: d1Err?.message || 'Database sync failed after the eBay listing was revised.'
    });
    await writeSyncAudit(env, {
      operation_id: operationId,
      phase: 'outcome',
      user_id: userId,
      item,
      actor,
      operation,
      direction: 'outpost_to_ebay',
      route,
      ebay_listing_id: ebayListingId,
      ebay_offer_id: ebayOfferId,
      ebay_inventory_sku: ebayInventorySku,
      preview_token: previewToken || null,
      idempotency_key: idempotencyKey,
      payload_hash: payloadHash,
      changes,
      result: 'partial',
      ebay_error: { message: d1Err?.message || 'D1 batch failed after eBay push succeeded' },
      reversible: true,
      undo_of: undoOf
    }).catch(() => {});
  }

  return {
    ok: true,
    status: outcomeResult,
    partial: outcomeResult === 'partial',
    operation_id: operationId,
    no_changes: false,
    changed: appliedFields.length > 0 ? appliedFields : changes.map(c => c.field),
    changes,
    applied_fields: appliedFields,
    failed_fields: failedFields,
    per_field_status: perFieldStatus,
    retry_guidance: retryGuidance,
    d1_updated: d1Updated,
    inventory: readBackInventory,
    offer: readBackOffer,
    snapshot,
    snapshot_error: snapshotError,
    warnings,
    unpersisted_fields: unpersistedFields,
    description_matches: descriptionMatches,
    merged_aspects: aspectsApplied ? mergedAspects : null,
    inventory_description_skipped: inventoryDescriptionSkipped,
    inventory_weight_dropped: inventoryWeightDropped
  };
}

/**
 * Checks whether an audit record is eligible for guarded undo and computes conflict diff.
 */
export async function previewUndoOperation({ env, userId, actor, operationId, accessToken = null }) {
  const original = await getAuditOperation(env.DB, userId, operationId);
  if (!original) {
    return { ok: false, httpStatus: 404, code: 'AUDIT_OP_NOT_FOUND', error: `Audit operation ${operationId} not found.` };
  }
  if (!original.reversible) {
    return {
      ok: false,
      httpStatus: 409,
      code: 'IRREVERSIBLE_OPERATION',
      error: original.irreversible_reason || `Operation "${original.operation}" is not reversible.`
    };
  }
  const existingUndo = await findUndoRecordForOperation(env.DB, userId, operationId);
  if (existingUndo) {
    return {
      ok: false,
      httpStatus: 409,
      code: 'ALREADY_UNDONE',
      error: `Operation ${operationId} was already undone by ${existingUndo.operation_id}. To revert the undo, preview undoing ${existingUndo.operation_id}.`
    };
  }
  if (!original.item_id) {
    return { ok: false, httpStatus: 409, code: 'IRREVERSIBLE_OPERATION', error: 'No item linked to this operation.' };
  }
  const item = await env.DB.prepare('SELECT * FROM auction_items WHERE id = ? AND user_id = ?').bind(original.item_id, userId).first();
  if (!item) {
    return { ok: false, httpStatus: 409, code: 'ITEM_DELETED', error: 'Item no longer exists in Outpost; undo cannot proceed.' };
  }

  const attrsParsed = parseAttributesObject(item.attributes);
  const currentOutpost = buildOutpostComparableState(item, attrsParsed.value);

  // Pull or local edit undo: verify Outpost still holds the exact `after` values
  if (original.direction === 'ebay_to_outpost' || original.direction === 'local_only') {
    const conflicts = [];
    const undoChanges = [];
    for (const ch of original.changes) {
      const currentVal = ch.field === 'aspects'
        ? (attrsParsed.value?.ebay_aspects ?? null)
        : (currentOutpost[ch.field] !== undefined ? currentOutpost[ch.field] : (item[ch.field] ?? attrsParsed.value?.[ch.field] ?? null));
      if (!valuesEqual(currentVal, ch.after)) {
        conflicts.push({
          field: ch.field,
          expected_after: ch.after,
          current_value: currentVal,
          original_before: ch.before,
          message: `Field "${ch.field}" changed since operation ${operationId}; refusing to overwrite newer edit.`
        });
      } else {
        undoChanges.push({ field: ch.field, before: currentVal, after: ch.before });
      }
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'UNDO_CONFLICT',
        error: 'Cannot undo: one or more fields were edited after this operation. Newer local edits were preserved.',
        conflicts,
        diff: conflicts.map(c => ({
          field: c.field,
          outpost_value: c.current_value,
          ebay_value: null,
          proposed_value: c.original_before,
          winning_side: 'conflict',
          changed: true,
          conflict: true,
          risk_flags: [{ code: 'undo_conflict', severity: 'high', message: c.message }]
        }))
      };
    }
    const payloadHash = await sha256Hex({ undo_of: operationId, changes: undoChanges });
    const previewToken = await createPreviewToken(env, {
      item_id: item.id,
      user_id: userId,
      actor,
      direction: 'local_only',
      operation: SYNC_OPERATIONS.UNDO,
      payload_hash: payloadHash,
      selected_fields: undoChanges.map(c => c.field),
      outpost_hash: await sha256Hex(currentOutpost),
      ebay_hash: 'none'
    });
    return {
      ok: true,
      mode: 'outpost_restore',
      original,
      item,
      changes: undoChanges,
      preview_token: previewToken,
      payload_hash: payloadHash,
      confirm_summary: `Undo ${original.operation}: Restore ${undoChanges.length} field(s) on "${item.item_name}" in Outpost.`
    };
  }

  // Push undo: verify live eBay still holds the exact `after` values and listing ID matches!
  if (original.direction === 'outpost_to_ebay') {
    if (!accessToken) {
      return { ok: false, httpStatus: 401, code: 'EBAY_AUTH_REQUIRED', error: 'eBay connection required to preview undo of a push.' };
    }
    const { liveInventory, liveOffer } = await fetchLiveEbayState(env, accessToken, item);
    if (!liveInventory || !liveOffer) {
      return { ok: false, httpStatus: 409, code: 'EBAY_LISTING_NOT_FOUND', error: 'Live eBay listing or offer could not be loaded for undo.' };
    }
    const liveListingId = String(liveOffer?.listing?.listingId || '').trim();
    if (original.ebay_listing_id && liveListingId && liveListingId !== String(original.ebay_listing_id)) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'EBAY_LISTING_ID_MISMATCH',
        error: `Listing ID drifted (${original.ebay_listing_id} -> ${liveListingId}); undo blocked.`
      };
    }
    const liveState = buildEbayComparableState(liveInventory, liveOffer);
    const conflicts = [];
    const undoChanges = [];
    const restorePatch = {};

    for (const ch of original.changes) {
      if (ch.field === 'aspects' && ch.after && typeof ch.after === 'object') {
        const liveAspects = liveState.aspects || {};
        const restoredAspects = { ...liveAspects };
        let keyConflict = false;
        for (const [k, afterVal] of Object.entries(ch.after)) {
          const liveVal = Object.prototype.hasOwnProperty.call(liveAspects, k) ? liveAspects[k] : null;
          if (!valuesEqual(liveVal, afterVal)) {
            conflicts.push({
              field: `aspects.${k}`,
              expected_after: afterVal,
              current_value: liveVal,
              original_before: ch.before?.[k] ?? null,
              message: `Aspect "${k}" changed on eBay since ${operationId}; undo blocked to avoid overwriting live drift.`
            });
            keyConflict = true;
          } else {
            const origBefore = ch.before && Object.prototype.hasOwnProperty.call(ch.before, k) ? ch.before[k] : null;
            if (origBefore === null || origBefore === undefined) {
              delete restoredAspects[k];
            } else {
              restoredAspects[k] = origBefore;
            }
          }
        }
        if (!keyConflict) {
          restorePatch.aspects = restoredAspects;
          restorePatch._replaceAspectsExact = true;
          undoChanges.push({ field: 'aspects', before: ch.after, after: ch.before });
        }
      } else {
        const liveVal = liveState[ch.field] ?? null;
        if (!valuesEqual(liveVal, ch.after)) {
          conflicts.push({
            field: ch.field,
            expected_after: ch.after,
            current_value: liveVal,
            original_before: ch.before,
            message: `Field "${ch.field}" changed on eBay since ${operationId}; undo blocked.`
          });
        } else {
          restorePatch[ch.field] = ch.before;
          undoChanges.push({ field: ch.field, before: liveVal, after: ch.before });
        }
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'UNDO_CONFLICT',
        error: 'Cannot undo push: live eBay listing drifted since this operation.',
        conflicts,
        diff: conflicts.map(c => ({
          field: c.field,
          outpost_value: c.original_before,
          ebay_value: c.current_value,
          proposed_value: c.original_before,
          winning_side: 'conflict',
          changed: true,
          conflict: true,
          risk_flags: [{ code: 'undo_conflict', severity: 'high', message: c.message }]
        }))
      };
    }

    const { outpostHash, ebayHash } = await computeSideHashes(currentOutpost, liveState);
    const payloadHash = await sha256Hex({ undo_of: operationId, changes: undoChanges });
    const previewToken = await createPreviewToken(env, {
      item_id: item.id,
      user_id: userId,
      actor,
      direction: 'push',
      operation: SYNC_OPERATIONS.UNDO,
      payload_hash: payloadHash,
      selected_fields: undoChanges.map(c => c.field),
      outpost_hash: outpostHash,
      ebay_hash: ebayHash
    });
    return {
      ok: true,
      mode: 'ebay_restore',
      original,
      item,
      liveInventory,
      liveOffer,
      restorePatch,
      changes: undoChanges,
      preview_token: previewToken,
      payload_hash: payloadHash,
      confirm_summary: `Undo Push to eBay: Restore ${undoChanges.length} field(s) on listing ${original.ebay_listing_id || item.ebay_listing_id}. Listing ID will not change.`
    };
  }

  return { ok: false, httpStatus: 409, code: 'IRREVERSIBLE_OPERATION', error: 'This operation type cannot be undone.' };
}
