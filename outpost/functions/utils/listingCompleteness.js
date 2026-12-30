/**
 * listingCompleteness.js - Deterministic 0-100 listing completeness scoring.
 * Pure ESM (zero Node-only imports, zero eBay subrequests).
 * Shared between Cloudflare Workers and React UI.
 */

import { resolveItemEffectiveFloor, EBAY_TITLE_MAX_CHARS } from './syncModel.js';
import { getAuthenticatorPolicy } from './authenticatorPolicy.js';
import {
  MIN_EST_SHIPPING_COST,
  COMPLETENESS_POOR_THRESHOLD,
  COMPLETENESS_NEEDS_WORK_THRESHOLD,
  COMPLETENESS_EXCELLENT_THRESHOLD
} from './constants.js';

const LOCAL_PICKUP_PLATFORMS = new Set([
  'facebook marketplace',
  'local pickup',
  'offerup',
  'craigslist',
  'in-person',
  'local',
  'local / direct'
]);

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function parseOptionalJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLocalPickupPlatform(platform) {
  const norm = String(platform || '').trim().toLowerCase();
  if (!norm) return false;
  if (LOCAL_PICKUP_PLATFORMS.has(norm)) return true;
  return norm.includes('local') || norm.includes('pickup');
}

function isNonEmptyAspectValue(val) {
  if (val == null) return false;
  if (Array.isArray(val)) return val.some(v => String(v ?? '').trim() !== '');
  return String(val).trim() !== '';
}

function countImageUrlsField(field) {
  if (!field) return 0;
  if (Array.isArray(field)) {
    return field.filter(u => typeof u === 'string' && u.trim() !== '').length;
  }
  if (typeof field === 'object') {
    if (Array.isArray(field.ordered)) {
      return field.ordered.filter(u => typeof u === 'string' && u.trim() !== '').length;
    }
    if (Array.isArray(field.set)) {
      return field.set.filter(u => typeof u === 'string' && u.trim() !== '').length;
    }
    if (typeof field.cover === 'string' && field.cover.trim() !== '') return 1;
  }
  return 0;
}

export const LISTING_COMPLETENESS_LABEL = 'Listing completeness';

const UNCERTIFIED_AUTH_NAMES = new Set([
  '',
  'raw',
  'uncertified',
  'none',
  'other',
  'n/a',
  'unlabeled'
]);

/**
 * Plain-language summary of fields excluded from the 0-100 Listing completeness score.
 * Storage location is always excluded (tracked in Ops checklist).
 * Shipping/package fields (weight, dimensions, outbound estimate) are excluded
 * when trackShippingPackage is disabled.
 */
export function getCompletenessExcludedFields({ trackShippingPackage = true, trackStorageLocation = true } = {}) {
  const excluded = [];
  if (!trackShippingPackage) {
    excluded.push('shipping/package fields (weight, dimensions, outbound estimate)');
  }
  excluded.push(trackStorageLocation ? 'storage location' : 'storage location (tracking disabled)');

  let note = '';
  if (!trackShippingPackage) {
    note = trackStorageLocation
      ? 'Excludes shipping/package fields (weight, dimensions, outbound estimate) and storage location (tracked in Ops checklist).'
      : 'Excludes shipping/package fields (weight, dimensions, outbound estimate) and storage location (tracking disabled).';
  } else {
    note = trackStorageLocation
      ? 'Excludes storage location (tracked in Ops checklist).'
      : 'Excludes storage location (tracking disabled).';
  }
  return {
    excluded_fields: excluded,
    excluded_note: note
  };
}

/**
 * Resolves photo count and authoritative source priority without eBay calls.
 * Priority:
 *   1. ebay_sync_snapshots.ebay_snapshot_json.image_urls (object { cover, set, ordered } or array)
 *   2. auction_items.attributes.image_urls (array)
 *   3. primary image_url field (counts as 1, flagged outpost_primary_only)
 *   4. numeric item.image_count fallback (flagged outpost_image_count; never triggers photos_under_4)
 */
export function resolveItemPhotoInfo(item = {}, snapshotJson = null) {
  const attrs = parseJsonObject(item?.attributes);
  const snap = parseJsonObject(snapshotJson);

  // 1. eBay snapshot baseline image_urls (handles { cover, set, ordered } object and plain array)
  const snapCount = countImageUrlsField(snap?.image_urls);
  if (snapCount > 0) {
    return { photoCount: snapCount, photoSource: 'ebay_snapshot' };
  }

  // 2. attributes.image_urls array
  const attrArr = Array.isArray(attrs?.image_urls) ? attrs.image_urls : [];
  const attrCount = attrArr.filter(u => typeof u === 'string' && u.trim() !== '').length;
  if (attrCount > 0) {
    return { photoCount: attrCount, photoSource: 'outpost_attributes' };
  }

  // 3. Single primary image URL fallback
  const primary = String(
    item?.image_url || item?.ebay_image_url || attrs?.image_url || attrs?.ebay_image_url || ''
  ).trim();
  if (primary) {
    return { photoCount: 1, photoSource: 'outpost_primary_only' };
  }

  // 4. Precomputed image_count fallback (readiness parity without triggering photos_under_4)
  const numericCount = Number(item?.image_count || 0);
  if (Number.isFinite(numericCount) && numericCount > 0) {
    return { photoCount: Math.floor(numericCount), photoSource: 'outpost_image_count' };
  }

  return { photoCount: 0, photoSource: 'none' };
}

/**
 * Canonical rule for whether a Listed non-bundle item has fewer than 4 photos.
 * Shared between Attention Engine (listed_photos_under_4), completeness API summary,
 * and Dashboard Photo issues count so all surfaces agree by construction.
 */
export function isListedPhotoUnder4(item = {}, completenessOrPhotoInfo = null) {
  if (String(item?.status || '') !== 'Listed') return false;
  if (item?.bundle_parent_id) return false;
  const info = completenessOrPhotoInfo && typeof completenessOrPhotoInfo === 'object'
    ? completenessOrPhotoInfo
    : resolveItemPhotoInfo(item, null);
  const photoSource = String(info?.photo_source ?? info?.photoSource ?? 'none');
  if (photoSource === 'outpost_image_count') return false;
  const photoCount = Number(info?.photo_count ?? info?.photoCount ?? 0);
  return Number.isFinite(photoCount) && photoCount < 4;
}

export function getCompletenessGrade(score) {
  const s = Number(score) || 0;
  if (s >= COMPLETENESS_EXCELLENT_THRESHOLD) return 'Excellent';
  if (s >= COMPLETENESS_NEEDS_WORK_THRESHOLD) return 'Good';
  if (s >= COMPLETENESS_POOR_THRESHOLD) return 'Needs Work';
  return 'Poor';
}

function hasConditionDescriptorValue(descriptors, requiredId) {
  if (!descriptors || typeof descriptors !== 'object') return false;
  const reqKey = String(requiredId).trim();
  if (!reqKey) return true;
  if (Array.isArray(descriptors)) {
    return descriptors.some(d => {
      if (!d || typeof d !== 'object') return false;
      const name = String(d.name ?? d.id ?? '').trim();
      if (name !== reqKey) return false;
      const vals = Array.isArray(d.values) ? d.values : (d.value != null ? [d.value] : []);
      return vals.some(v => String(v ?? '').trim() !== '');
    });
  }
  const direct = descriptors[reqKey];
  if (direct == null) return false;
  if (Array.isArray(direct)) return direct.some(v => String(v ?? '').trim() !== '');
  if (typeof direct === 'object') {
    const vals = Array.isArray(direct.values) ? direct.values : (direct.value != null ? [direct.value] : []);
    return vals.some(v => String(v ?? '').trim() !== '');
  }
  return String(direct).trim() !== '';
}

/**
 * Computes deterministic 0-100 listing completeness score across 8 weighted categories.
 * Zero eBay subrequests.
 */
export function computeListingCompleteness(item = {}, options = {}) {
  const attrs = parseJsonObject(item?.attributes);
  const trackShippingPackage = options.trackShippingPackage !== false && options.trackShippingPackage !== 0;
  const trackStorageLocation = options.trackStorageLocation !== false && options.trackStorageLocation !== 0;
  const photoInfo = (options.photoCount != null && options.photoSource)
    ? { photoCount: Number(options.photoCount) || 0, photoSource: String(options.photoSource) }
    : resolveItemPhotoInfo(item, options.snapshotJson || null);
  const pv = options.photoVerification && typeof options.photoVerification === 'object'
    ? options.photoVerification
    : null;

  const categories = [];
  const hasNotesImg = /\bhttps?:\/\/[^\s|]+\.(?:jpg|jpeg|png|webp)\b/i.test(String(item?.notes || ''));
  const hasPhoto = photoInfo.photoCount > 0 || hasNotesImg;
  const isVine = Boolean(
    item?.is_vinescout ||
    attrs?.is_vinescout ||
    attrs?.source === 'amazon_vinescout' ||
    (typeof item?.invoice_ref === 'string' && item.invoice_ref.startsWith('AMAZON-'))
  );
  const hasCost = (Number(item?.true_total_cost) > 0) || (Number(item?.unit_price) > 0) || isVine;
  const weightOz = Number(attrs.weight_oz || 0);
  const pkgLen = Number(attrs.pkg_length_in || 0);
  const pkgWid = Number(attrs.pkg_width_in || 0);
  const pkgHgt = Number(attrs.pkg_height_in || 0);
  const hasPackageWeight = weightOz > 0;
  const hasPackageDims = pkgLen > 0 && pkgWid > 0 && pkgHgt > 0;
  const estShip = Number(item?.est_shipping_cost || 0);
  const isLocal = isLocalPickupPlatform(item?.platform);
  const hasShippingEstimate = isLocal || estShip >= MIN_EST_SHIPPING_COST;
  const storageLocationSet = Boolean(String(item?.storage_location || '').trim());

  let hasEbayTitle = false;
  let hasCondition = false;
  let authSummary = {
    requiresNumber: false,
    isNonNumbered: false,
    hasCertNumber: false,
    rawAuth: ''
  };
  let pricingSummary = {
    floorCheckPass: false,
    belowFloor: false
  };

  // 1. eBay Title (15 pts)
  {
    const max = 15;
    let earned = 0;
    const deductions = [];
    const ebayTitle = String(attrs.ebay_title || item?.ebay_title || '').trim();
    hasEbayTitle = Boolean(ebayTitle);
    if (!ebayTitle) {
      deductions.push({
        code: 'missing_ebay_title',
        points: 15,
        message: 'Add an eBay listing title (50 to 80 characters recommended).',
        fix: { tab: 'details', action: 'edit_ebay_title', anchor: 'fix-anchor-ebay-title' }
      });
    } else if (ebayTitle.length > EBAY_TITLE_MAX_CHARS) {
      earned = 0;
      deductions.push({
        code: 'title_too_long',
        points: 15,
        message: `eBay title is ${ebayTitle.length} chars (exceeds ${EBAY_TITLE_MAX_CHARS} max).`,
        fix: { tab: 'details', action: 'edit_ebay_title', anchor: 'fix-anchor-ebay-title' }
      });
    } else {
      earned = 10;
      if (ebayTitle.length >= 50) {
        earned += 5;
      } else {
        deductions.push({
          code: 'title_short',
          points: 5,
          message: `eBay title is ${ebayTitle.length} chars; 50 to 80 chars improves search reach.`,
          fix: { tab: 'details', action: 'edit_ebay_title', anchor: 'fix-anchor-ebay-title' }
        });
      }
    }
    categories.push({ key: 'title', label: 'eBay Title', earned, max, deductions });
  }

  // 2. Description (10 pts)
  {
    const max = 10;
    let earned = 0;
    const deductions = [];
    const plainDesc = stripHtml(attrs.ebay_description || item?.ebay_description || '');
    if (plainDesc.length >= 200) {
      earned = 10;
    } else if (plainDesc.length >= 1) {
      earned = 5;
      deductions.push({
        code: 'description_short',
        points: 5,
        message: `Description is ${plainDesc.length} chars (200+ plain-text chars recommended).`,
        fix: { tab: 'details', action: 'edit_ebay_description', anchor: 'fix-anchor-listing-specs' }
      });
    } else {
      earned = 0;
      deductions.push({
        code: 'description_empty',
        points: 10,
        message: 'Add a buyer-facing eBay listing description.',
        fix: { tab: 'details', action: 'edit_ebay_description', anchor: 'fix-anchor-listing-specs' }
      });
    }
    categories.push({ key: 'description', label: 'Description', earned, max, deductions, meta: { plain_length: plainDesc.length } });
  }

  // 3. Category & Item Specifics (20 pts)
  {
    const max = 20;
    let earned = 0;
    const deductions = [];
    const categoryId = String(attrs.category_id || item?.category_id || '').trim();
    const aspects = parseJsonObject(attrs.ebay_aspects || item?.ebay_aspects);
    const rawRequiredSource = attrs.ebay_aspects_required != null
      ? attrs.ebay_aspects_required
      : item?.ebay_aspects_required;
    const parsedRequiredList = parseOptionalJsonArray(rawRequiredSource);
    const requiredAspectsLoaded = parsedRequiredList !== null;
    const requiredList = requiredAspectsLoaded
      ? parsedRequiredList.map(r => String(r || '').trim()).filter(Boolean)
      : [];

    if (categoryId) {
      earned += 5;
    } else {
      deductions.push({
        code: 'missing_category_id',
        points: 5,
        message: 'Assign an eBay leaf category ID.',
        fix: { tab: 'details', action: 'edit_category', anchor: 'fix-anchor-ebay-specifics' }
      });
    }

    // Build case-insensitive lookup of filled aspects
    const aspectLookup = new Map();
    let totalFilled = 0;
    for (const [k, v] of Object.entries(aspects)) {
      if (isNonEmptyAspectValue(v)) {
        totalFilled += 1;
        aspectLookup.set(String(k).trim().toLowerCase(), true);
      }
    }

    let missingRequiredNames = [];
    if (requiredList.length > 0) {
      let filledReq = 0;
      for (const reqName of requiredList) {
        if (aspectLookup.has(reqName.toLowerCase())) filledReq += 1;
        else missingRequiredNames.push(reqName);
      }
      const reqPts = Math.floor((10 * filledReq) / requiredList.length);
      earned += reqPts;
      if (missingRequiredNames.length > 0) {
        deductions.push({
          code: 'missing_required_aspects',
          points: 10 - reqPts,
          message: `Missing ${missingRequiredNames.length} required item specific(s): ${missingRequiredNames.slice(0, 4).join(', ')}.`,
          fix: { tab: 'details', action: 'edit_aspects', anchor: 'fix-anchor-ebay-specifics' },
          missing_aspects: missingRequiredNames
        });
      }
    } else if (requiredAspectsLoaded && categoryId) {
      // Required specifics list was explicitly loaded from Taxonomy with 0 required aspects.
      earned += 10;
    } else if (categoryId) {
      earned += 5;
      deductions.push({
        code: 'required_aspects_unknown',
        points: 5,
        message: totalFilled > 0
          ? 'Item specifics are populated, but the category required specifics list has not been loaded yet.'
          : 'Required item specifics list has not been loaded for this category yet.',
        fix: { tab: 'details', action: 'edit_aspects', anchor: 'fix-anchor-ebay-specifics' }
      });
    } else if (totalFilled === 0) {
      deductions.push({
        code: 'missing_required_aspects',
        points: 10,
        message: 'Load category item specifics and fill all required fields.',
        fix: { tab: 'details', action: 'edit_aspects', anchor: 'fix-anchor-ebay-specifics' }
      });
    }

    const totalPts = totalFilled >= 8 ? 5 : Math.floor((5 * totalFilled) / 8);
    earned += totalPts;
    if (totalPts < 5) {
      deductions.push({
        code: 'few_aspects_filled',
        points: 5 - totalPts,
        message: `${totalFilled} item specific(s) filled (8+ recommended for search filters).`,
        fix: { tab: 'details', action: 'edit_aspects', anchor: 'fix-anchor-ebay-specifics' }
      });
    }

    categories.push({
      key: 'category_specifics',
      label: 'Category & Specifics',
      earned,
      max,
      deductions,
      meta: {
        has_category_id: Boolean(categoryId),
        filled_aspects: totalFilled,
        required_aspects_total: requiredList.length,
        required_aspects_loaded: requiredAspectsLoaded,
        missing_required_aspects: missingRequiredNames
      }
    });
  }

  // 4. Condition (10 pts)
  {
    const max = 10;
    let earned = 0;
    const deductions = [];
    const cond = String(item?.item_condition || item?.condition || attrs.condition || '').trim();
    hasCondition = Boolean(cond);
    if (cond) {
      earned += 6;
    } else {
      deductions.push({
        code: 'missing_condition',
        points: 6,
        message: 'Set an item condition.',
        fix: { tab: 'details', action: 'edit_condition', anchor: 'fix-anchor-condition' }
      });
    }

    const reqDescIds = parseJsonArray(attrs.condition_descriptor_required_ids)
      .map(id => String(id || '').trim())
      .filter(Boolean);
    const descriptors = attrs.condition_descriptors;
    if (reqDescIds.length === 0) {
      earned += 4;
    } else {
      const missingDesc = reqDescIds.filter(id => !hasConditionDescriptorValue(descriptors, id));
      if (missingDesc.length === 0) {
        earned += 4;
      } else {
        deductions.push({
          code: 'missing_condition_descriptors',
          points: 4,
          message: `Missing required condition descriptor(s): ${missingDesc.join(', ')}.`,
          fix: { tab: 'details', action: 'edit_condition', anchor: 'fix-anchor-condition' },
          missing_descriptors: missingDesc
        });
      }
    }
    categories.push({ key: 'condition', label: 'Condition', earned, max, deductions });
  }

  // 5. Photos (15 pts)
  {
    const max = 15;
    let earned = 0;
    const deductions = [];
    const count = Math.max(0, Number(photoInfo.photoCount) || 0);
    if (count >= 8) {
      earned = 15;
    } else if (count >= 4) {
      earned = 10;
      deductions.push({
        code: 'photos_under_8',
        points: 5,
        message: `${count} photo(s) recorded (8+ photos recommended).`,
        fix: { tab: 'details', action: 'pull_image', anchor: 'fix-anchor-photos' }
      });
    } else if (count >= 1) {
      earned = 5;
      deductions.push({
        code: 'photos_under_4',
        points: 10,
        message: photoInfo.photoSource === 'outpost_primary_only'
          ? 'Only primary image URL stored locally (multi-photo count not synced from eBay snapshot).'
          : `${count} photo(s) recorded (at least 4 recommended).`,
        fix: { tab: 'details', action: 'pull_image', anchor: 'fix-anchor-photos' }
      });
    } else {
      earned = 0;
      deductions.push({
        code: 'missing_photos',
        points: 15,
        message: 'No photos attached to this item.',
        fix: { tab: 'details', action: 'pull_image', anchor: 'fix-anchor-photos' }
      });
    }
    categories.push({
      key: 'photos',
      label: 'Photos',
      earned,
      max,
      deductions,
      meta: {
        photo_count: count,
        photo_source: photoInfo.photoSource,
        ...(pv ? {
          health_status: pv.health_status || 'unchecked',
          broken_url_count: Number(pv.broken_url_count || 0),
          low_res_url_count: Number(pv.low_res_url_count || 0),
          parity_status: pv.parity_status || 'unknown',
          visual_status: pv.visual_status || 'unverified',
          health_checked_at: pv.health_checked_at || null
        } : {})
      }
    });
  }

  // 6. Authentication (10 pts)
  {
    const max = 10;
    let earned = 0;
    const deductions = [];
    const rawAuth = String(item?.authenticator || attrs.authenticator || '').replace(/#.*$/, '').trim();
    const authPolicy = getAuthenticatorPolicy(rawAuth);
    const certNumForHealth = String(item?.cert_number || attrs.cert_number || '').trim();
    const requiresCertNumber = !authPolicy.isUncertified && !authPolicy.isNonNumbered && !UNCERTIFIED_AUTH_NAMES.has(rawAuth.toLowerCase());
    authSummary = {
      requiresNumber: requiresCertNumber,
      isNonNumbered: authPolicy.isNonNumbered,
      hasCertNumber: Boolean(certNumForHealth),
      rawAuth
    };
    let authMeta = null;

    if (authPolicy.isUncertified) {
      earned = 10;
    } else if (authPolicy.isNonNumbered) {
      const certVerified = Number(item?.cert_verified ?? attrs.cert_verified ?? 0) === 1;
      const visualVerified = pv?.visual_status === 'verified';
      const mismatchFlagged = pv?.visual_status === 'mismatch_flagged';
      const coaConfirmed = (certVerified || visualVerified) && !mismatchFlagged;
      if (coaConfirmed) {
        earned = 10;
      } else {
        earned = 5;
        deductions.push({
          code: 'coa_unconfirmed',
          points: 5,
          message: `Confirm ${authPolicy.canonical} paper COA visually (no numbered hologram required).`,
          fix: { tab: 'details', action: 'verify_coa', anchor: 'fix-anchor-auth-cert' }
        });
      }
      authMeta = {
        auth_mode: 'non_numbered_coa',
        authenticator: authPolicy.canonical,
        coa_confirmed: coaConfirmed
      };
    } else {
      const certNum = String(item?.cert_number || attrs.cert_number || '').trim();
      const certVerified = Number(item?.cert_verified ?? attrs.cert_verified ?? 0) === 1;
      if (certNum) {
        earned += 5;
      } else {
        deductions.push({
          code: 'missing_cert_number',
          points: 5,
          message: `Record the ${rawAuth} cert number.`,
          fix: { tab: 'details', action: 'edit_cert', anchor: 'fix-anchor-auth-cert' }
        });
      }
      if (certVerified) {
        earned += 5;
      } else {
        deductions.push({
          code: 'cert_unverified',
          points: 5,
          message: 'Verify the physical cert hologram with the authenticator.',
          fix: { tab: 'details', action: 'verify_cert', anchor: 'fix-anchor-auth-cert' }
        });
      }
    }
    categories.push({
      key: 'authentication',
      label: 'Authentication',
      earned,
      max,
      deductions,
      not_applicable: authPolicy.isUncertified,
      ...(authMeta ? { meta: authMeta } : {})
    });
  }

  // 7. Shipping Package (10 pts)
  if (trackShippingPackage) {
    const max = 10;
    let earned = 0;
    const deductions = [];

    if (hasPackageWeight) {
      earned += 4;
    } else {
      deductions.push({
        code: 'missing_weight_oz',
        points: 4,
        message: 'Add package weight (oz).',
        fix: { tab: 'details', action: 'bulk_edit_shipping', anchor: 'fix-anchor-package-specs' }
      });
    }
    if (hasPackageDims) {
      earned += 4;
    } else {
      deductions.push({
        code: 'missing_package_dims',
        points: 4,
        message: 'Add package length, width, and height (in).',
        fix: { tab: 'details', action: 'bulk_edit_shipping', anchor: 'fix-anchor-package-specs' }
      });
    }
    if (hasShippingEstimate) {
      earned += 2;
    } else {
      deductions.push({
        code: 'shipping_estimate_low',
        points: 2,
        message: `Estimated outbound shipping should be at least $${MIN_EST_SHIPPING_COST.toFixed(2)}.`,
        fix: { tab: 'financial', action: 'edit_shipping', anchor: 'fix-anchor-outbound-shipping' }
      });
    }
    categories.push({ key: 'shipping_package', label: 'Shipping Package', earned, max, deductions });
  }

  // 8. Pricing (10 pts)
  {
    const max = 10;
    let earned = 0;
    const deductions = [];
    const price = Number(item?.current_list_price || 0);
    const floor = resolveItemEffectiveFloor(item);
    const floorVal = Number(floor) || 0;
    const ask = price || Number(item?.suggested_list_price) || 0;
    const belowFloor = floorVal > 0 && price > 0 && (Math.round(price * 100) < Math.round(floorVal * 100));
    pricingSummary = {
      floorCheckPass: !belowFloor && (floorVal <= 0 || (ask > 0 && Math.round(ask * 100) >= Math.round(floorVal * 100))),
      belowFloor
    };

    if (price > 0) {
      earned += 4;
    } else {
      deductions.push({
        code: 'price_zero_or_missing',
        points: 4,
        message: 'Set a list price greater than $0.00.',
        fix: { tab: 'financial', action: 'review_pricing', anchor: 'fix-anchor-pricing-controls' }
      });
    }
    if (floor != null && floor > 0) {
      earned += 3;
    } else {
      deductions.push({
        code: 'missing_floor_price',
        points: 3,
        message: 'Set a break-even floor or cost basis.',
        fix: { tab: 'financial', action: 'edit_pricing', anchor: 'fix-anchor-floor-price' }
      });
    }
    if (price > 0 && floor != null && floor > 0 && Math.round(price * 100) >= Math.round(floor * 100)) {
      earned += 3;
    } else if (price > 0 && floor != null && floor > 0) {
      deductions.push({
        code: 'price_below_floor',
        points: 3,
        message: `List price ($${price.toFixed(2)}) is below floor ($${floor.toFixed(2)}).`,
        fix: { tab: 'financial', action: 'review_pricing', anchor: 'fix-anchor-pricing-controls' }
      });
    }
    categories.push({ key: 'pricing', label: 'Pricing', earned, max, deductions });
  }

  const rawEarned = categories.reduce((sum, c) => sum + c.earned, 0);
  const rawMax = categories.reduce((sum, c) => sum + c.max, 0);
  const score = rawMax > 0
    ? Math.max(0, Math.min(100, Math.round((rawEarned / rawMax) * 100)))
    : 0;
  const grade = getCompletenessGrade(score);
  const topDeductions = categories
    .flatMap(c => c.deductions)
    .sort((a, b) => b.points - a.points)
    .slice(0, 3);

  const exclusionInfo = getCompletenessExcludedFields({ trackShippingPackage, trackStorageLocation });
  const healthChecks = {
    photo: hasPhoto,
    cost: hasCost,
    shipping: hasShippingEstimate,
    is_local_pickup: isLocal,
    condition: hasCondition,
    cert: !authSummary.requiresNumber || authSummary.hasCertNumber,
    cert_requires_number: authSummary.requiresNumber,
    cert_is_non_numbered: authSummary.isNonNumbered,
    authenticator: authSummary.rawAuth,
    floor: pricingSummary.floorCheckPass,
    belowFloor: pricingSummary.belowFloor,
    package_weight: hasPackageWeight,
    package_dims: hasPackageDims,
    storage_location: storageLocationSet,
    has_ebay_title: hasEbayTitle
  };

  return {
    score,
    score_label: LISTING_COMPLETENESS_LABEL,
    grade,
    max_raw_points: rawMax,
    excluded_fields: exclusionInfo.excluded_fields,
    excluded_note: exclusionInfo.excluded_note,
    settings: {
      track_shipping_package: trackShippingPackage,
      track_storage_location: trackStorageLocation
    },
    health_checks: healthChecks,
    categories,
    top_deductions: topDeductions,
    photo_count: photoInfo.photoCount,
    photo_source: photoInfo.photoSource,
    ops_checklist: {
      storage_location_enabled: trackStorageLocation,
      storage_location_set: storageLocationSet,
      ...(pv ? {
        photo_health_status: pv.health_status || 'unchecked',
        photo_health_passed: pv.health_status === 'ok' || pv.health_status === 'warning',
        photo_visual_status: pv.visual_status || 'unverified',
        photo_visual_verified: pv.visual_status === 'verified' || pv.visual_status === 'not_applicable'
      } : {})
    },
    scored_at: options.nowIso || new Date().toISOString().replace(/\.000Z$/, 'Z')
  };
}

/**
 * Derives the 6-check Listing Readiness summary directly from a
 * computeListingCompleteness() result so Readiness and Completeness never diverge.
 */
export function deriveReadinessFromCompleteness(completeness) {
  const hc = completeness?.health_checks || {};
  const photo = Boolean(hc.photo);
  const cost = Boolean(hc.cost);
  const shipping = Boolean(hc.shipping);
  const condition = Boolean(hc.condition);
  const cert = Boolean(hc.cert);
  const floor = Boolean(hc.floor);
  const belowFloor = Boolean(hc.belowFloor);

  const missing = [];
  const passed = [];

  if (photo) passed.push('Primary photo attached');
  else missing.push('Missing primary photo');

  if (cost) passed.push('Cost basis set');
  else missing.push('Missing cost basis');

  if (shipping) passed.push(hc.is_local_pickup ? 'Local pickup ($0 ship)' : `Outbound shipping >= $${MIN_EST_SHIPPING_COST.toFixed(2)}`);
  else missing.push(`Shipping estimate below $${MIN_EST_SHIPPING_COST.toFixed(2)}`);

  if (condition) passed.push('Condition assigned');
  else missing.push('Missing condition');

  if (cert) {
    passed.push(hc.cert_requires_number ? 'COA cert # recorded' : (hc.cert_is_non_numbered ? 'Paper COA (no cert # required)' : 'No COA required'));
  } else {
    missing.push('Missing COA cert #');
  }

  if (floor) passed.push('Meets break-even floor');
  else missing.push(belowFloor ? 'List price below break-even floor' : 'Target price below break-even floor');

  const score = [photo, cost, shipping, condition, cert, floor].filter(Boolean).length;
  const maxScore = 6;
  const level = (belowFloor || score <= 2)
    ? 'blocked'
    : (score === maxScore ? 'ready' : 'needs_info');

  return {
    score,
    maxScore,
    level,
    checks: { photo, cost, shipping, condition, cert, floor, belowFloor },
    missing,
    passed,
    score_label: completeness?.score_label || LISTING_COMPLETENESS_LABEL,
    excluded_note: completeness?.excluded_note || '',
    excluded_fields: completeness?.excluded_fields || []
  };
}

/**
 * Derives operational Attention alerts directly from a computeListingCompleteness()
 * result so Attention alerts, Readiness deductions, and completeness score share
 * one rule evaluation.
 */
export function getAttentionHealthAlerts(completeness, { trackShippingPackage = true, trackStorageLocation = true, isBundleChild = false } = {}) {
  const hc = completeness?.health_checks || {};
  const missingWeight = !hc.package_weight;
  const missingDims = !hc.package_dims;
  return {
    missing_package_weight_dims: Boolean(trackShippingPackage && (missingWeight || missingDims)),
    missing_weight: missingWeight,
    missing_dimensions: missingDims,
    missing_storage_location: Boolean(trackStorageLocation && !hc.storage_location),
    missing_cert_on_signed: Boolean(hc.cert_requires_number && !hc.cert),
    authenticator: hc.authenticator || '',
    missing_ebay_title: Boolean(!isBundleChild && !hc.has_ebay_title)
  };
}

/**
 * Returns non-overlapping listing specifics issues for Attention rule
 * `listing_specifics_incomplete`.
 *
 * Explicitly excludes signals already owned by Rec #2 rules:
 *   - missing_ebay_title -> owned by `missing_ebay_title`
 *   - description_empty -> owned by `outpost_description_empty_ebay_present`
 *   - weight/dims -> owned by `missing_package_weight_dims`
 *   - storage_location -> owned by `missing_storage_location`
 *   - cert missing/unverified -> owned by `missing_cert_on_signed` / `cert_unverified_aged`
 *   - price zero/below floor -> owned by `price_zero_or_missing` / `price_below_floor`
 *
 * Edge case #1: Only flags photos < 4 when a multi-photo source exists
 * ('ebay_snapshot' or 'outpost_attributes'). Never flags 'outpost_primary_only' or 'none'.
 */
export function getNonOverlappingSpecificsDetails(completeness) {
  const empty = {
    missing_codes: [],
    missing_fields: [],
    missing_required_aspects: [],
    missing_condition_descriptors: [],
    missing_messages: [],
    has_category_id: false,
    filled_aspects: 0,
    required_aspects_total: 0,
    required_aspects_known: false
  };
  if (!completeness || !Array.isArray(completeness.categories)) return empty;

  const missing_codes = [];
  const missing_fields = [];
  const missing_required_aspects = [];
  const missing_condition_descriptors = [];
  const missing_messages = [];

  const catSpec = completeness.categories.find(c => c.key === 'category_specifics');
  const has_category_id = Boolean(catSpec?.meta?.has_category_id);
  const filled_aspects = Number(catSpec?.meta?.filled_aspects || 0);
  const required_aspects_total = Number(catSpec?.meta?.required_aspects_total || 0);
  const required_aspects_known = Boolean(catSpec?.meta?.required_aspects_loaded) || required_aspects_total > 0;

  const photoSource = completeness.photo_source || 'none';
  const photoCount = Number(completeness.photo_count || 0);

  if (
    (photoSource === 'ebay_snapshot' || photoSource === 'outpost_attributes') &&
    photoCount < 4
  ) {
    missing_codes.push('photos_under_4');
    missing_fields.push(`photos (${photoCount}/4 min)`);
    missing_messages.push(`${photoCount} photo(s) recorded (at least 4 recommended).`);
  }

  for (const cat of completeness.categories) {
    for (const d of cat.deductions || []) {
      if (d.code === 'description_short') {
        missing_codes.push(d.code);
        missing_fields.push('ebay_description');
        if (d.message) missing_messages.push(d.message);
      } else if (d.code === 'missing_category_id') {
        missing_codes.push(d.code);
        missing_fields.push('category_id');
        if (d.message) missing_messages.push(d.message);
      } else if (d.code === 'missing_required_aspects') {
        missing_codes.push(d.code);
        const aspectNames = Array.isArray(d.missing_aspects)
          ? d.missing_aspects.filter(Boolean)
          : (Array.isArray(cat?.meta?.missing_required_aspects) ? cat.meta.missing_required_aspects.filter(Boolean) : []);
        if (aspectNames.length > 0) {
          for (const name of aspectNames) {
            if (!missing_required_aspects.includes(name)) missing_required_aspects.push(name);
            missing_fields.push(`required_aspect:${name}`);
          }
        } else {
          missing_fields.push('ebay_aspects');
        }
        if (d.message) missing_messages.push(d.message);
      } else if (d.code === 'missing_condition') {
        missing_codes.push(d.code);
        missing_fields.push('condition');
        if (d.message) missing_messages.push(d.message);
      } else if (d.code === 'missing_condition_descriptors') {
        missing_codes.push(d.code);
        const descIds = Array.isArray(d.missing_descriptors) ? d.missing_descriptors.filter(Boolean) : [];
        if (descIds.length > 0) {
          for (const id of descIds) {
            if (!missing_condition_descriptors.includes(id)) missing_condition_descriptors.push(id);
            missing_fields.push(`condition_descriptor:${id}`);
          }
        } else {
          missing_fields.push('condition_descriptors');
        }
        if (d.message) missing_messages.push(d.message);
      }
    }
  }

  return {
    missing_codes,
    missing_fields,
    missing_required_aspects,
    missing_condition_descriptors,
    missing_messages,
    has_category_id,
    filled_aspects,
    required_aspects_total,
    required_aspects_known
  };
}

export function getNonOverlappingSpecificsIssues(completeness) {
  return getNonOverlappingSpecificsDetails(completeness).missing_codes;
}
