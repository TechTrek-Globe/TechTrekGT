/**
 * photoVerification.js - Deterministic photo health, SSRF-safe URL probing,
 * resolution token checks, Outpost-vs-eBay parity, duplicate primary photo detection,
 * and memorabilia visual review validation.
 *
 * Pure ESM (zero Node-only imports). Shared between Cloudflare Workers and tests.
 * Zero em dashes anywhere in comments or strings.
 */

import {
  extractImageIdentity,
  normalizePhotosForSnapshot,
  describePhotoDiff
} from './syncSnapshot.js';

export const PHOTO_SINGLE_MAX_URLS = 12;
export const PHOTO_SINGLE_SUBREQUEST_CEILING = 16;
export const PHOTO_BATCH_MAX_ITEMS = 10;
export const PHOTO_BATCH_SUBREQUEST_CEILING = 25;
export const PHOTO_BATCH_COOLDOWN_MS = 5 * 60 * 1000;
export const PHOTO_MIN_BYTES = 5120;
export const PHOTO_PROBE_TIMEOUT_MS = 15000;
export const PHOTO_MAX_REDIRECTS = 3;

export const ALLOWED_PHOTO_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif'
]);

/**
 * Matches Worker CSP img-src allowlist in outpost/src/worker.js.
 */
export const ALLOWED_PHOTO_HOST_SUFFIXES = Object.freeze([
  'ebayimg.com',
  'ebaystatic.com',
  'media-amazon.com',
  'ssl-images-amazon.com',
  'pristineauction.com',
  'cloudfront.net',
  'amazonaws.com',
  'imgix.net'
]);

export const CHECKLIST_KEYS = Object.freeze([
  'front_shot',
  'back_or_alt_shot',
  'autograph_closeup',
  'hologram_coa_closeup',
  'cert_matches_record'
]);

export const VISUAL_STATUSES = Object.freeze([
  'unverified',
  'verified',
  'mismatch_flagged',
  'not_applicable'
]);

const BROKEN_PROBE_STATUSES = new Set([
  'broken_http',
  'invalid_content_type',
  'invalid_url',
  'disallowed_host',
  'tiny_file'
]);

const BLOCKED_PROBE_STATUSES = new Set([
  'blocked_by_cdn',
  'timeout',
  'network_error',
  'too_many_redirects'
]);

function safeParseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function isIpLiteralOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().trim();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // IPv6 literal wrapped in brackets or raw colon notation
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) {
    return true;
  }
  // IPv4 dotted-quad check
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return true;
  }
  // Decimal/hex single-token IP obfuscation check
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  return false;
}

/**
 * Validates that a photo URL is strict HTTPS and targets an allowlisted CDN host
 * matching Worker CSP img-src. Prevents SSRF against internal/private/arbitrary hosts.
 */
export function validateAllowedPhotoUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'invalid_url', message: 'Empty photo URL.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, reason: 'invalid_url', message: 'Malformed photo URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_url', message: `Unsupported scheme (${parsed.protocol}); only https: is allowed.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid_url', message: 'Embedded credentials in photo URL are not allowed.' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (isIpLiteralOrLocalHost(hostname)) {
    return { ok: false, reason: 'disallowed_host', message: `Host "${hostname}" is not permitted.` };
  }
  const allowed = ALLOWED_PHOTO_HOST_SUFFIXES.some(
    suffix => hostname === suffix || hostname.endsWith(`.${suffix}`)
  );
  if (!allowed) {
    return { ok: false, reason: 'disallowed_host', message: `Host "${hostname}" is outside the allowed photo CDN list.` };
  }
  return { ok: true, url: parsed.toString(), hostname };
}

/**
 * Parses zero-byte resolution hint tokens from eBay EPS or Amazon media URLs.
 */
export function extractImageResolutionToken(rawUrl) {
  const url = String(rawUrl || '');
  let widthHint = null;
  const ebayMatch = url.match(/\/s-l(\d+)\.(?:jpe?g|png|webp|gif)(?:\?|$)/i);
  if (ebayMatch) {
    widthHint = Number(ebayMatch[1]);
  } else {
    const amzMatch = url.match(/\._(?:[A-Za-z0-9]+_)*?(?:SL|SX|SY)(\d+)_(?:[A-Za-z0-9,_]*_)?\.(?:jpe?g|png|webp|gif)(?:\?|$)/i);
    if (amzMatch) {
      widthHint = Number(amzMatch[1]);
    }
  }
  if (!Number.isFinite(widthHint) || widthHint <= 0) {
    return { width_hint: null, quality: 'unknown' };
  }
  if (widthHint < 500) return { width_hint: widthHint, quality: 'low' };
  if (widthHint < 1000) return { width_hint: widthHint, quality: 'medium' };
  return { width_hint: widthHint, quality: 'high' };
}

/**
 * Deterministically reconstructs a displayable HTTPS URL for eBay EPS identity tokens
 * and legacy scheme-less i.ebayimg.com/00/s/.../z/.../$_<digits>.<ext> snapshot tokens.
 */
export function reconstructEbayDisplayUrl(identityToken) {
  const token = String(identityToken || '').trim();
  if (!token || /\s/.test(token) || token.includes('..')) return null;

  if (token.startsWith('ebayimg:/images/g/')) {
    const path = token.slice('ebayimg:'.length).replace(/\/+$/, '');
    if (!path || !/^\/images\/g\/[A-Za-z0-9_-]+$/i.test(path)) {
      return null;
    }
    return `https://i.ebayimg.com${path}/s-l1600.jpg`;
  }

  // Legacy eBay snapshot format: i.ebayimg.com/00/s/<base64-like-dim>/z/<id>/$_<digits>.<ext>
  if (/^i\.ebayimg\.com\/00\/s\/[A-Za-z0-9+_-]+={0,2}\/z\/[A-Za-z0-9_-]+\/\$_\d+\.(?:jpe?g|png|webp|gif)$/i.test(token)) {
    return `https://${token}`;
  }

  return null;
}

/**
 * Extracts ordered deduplicated Outpost photo URLs and source classification.
 */
export function extractItemPhotoUrls(item = {}) {
  const attrs = safeParseJsonObject(item?.attributes);
  const attrList = Array.isArray(attrs.image_urls)
    ? attrs.image_urls.map(u => String(u || '').trim()).filter(Boolean)
    : [];

  const dedupe = (urls) => {
    const out = [];
    const seen = new Set();
    for (const raw of urls) {
      const clean = String(raw || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  };

  if (attrList.length > 0) {
    const combined = dedupe([
      ...(item?.image_url ? [item.image_url] : []),
      ...attrList
    ]);
    return {
      primaryUrl: combined[0] || null,
      allUrls: combined,
      source: 'outpost_attributes'
    };
  }

  const singleCandidates = dedupe([
    item?.image_url,
    item?.ebay_image_url,
    attrs.ebay_image_url,
    attrs.image_url
  ].filter(Boolean));

  if (singleCandidates.length > 0) {
    return {
      primaryUrl: singleCandidates[0],
      allUrls: singleCandidates,
      source: 'outpost_primary_only'
    };
  }

  return { primaryUrl: null, allUrls: [], source: 'none' };
}

function parseContentLengthBytes(headers, status) {
  if (!headers || typeof headers.get !== 'function') return null;
  if (status === 206) {
    const cr = headers.get('content-range');
    if (cr) {
      const m = String(cr).match(/\/(\d+)\s*$/);
      if (m) {
        const total = Number(m[1]);
        if (Number.isFinite(total) && total >= 0) return total;
      }
    }
  }
  const cl = headers.get('content-length');
  if (cl == null || cl === '') return null;
  const num = Number(cl);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function normalizeMimeType(rawContentType) {
  if (!rawContentType) return '';
  const base = String(rawContentType).split(';')[0].trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Probes a single photo URL with strict SSRF/HTTPS host allowlist, manual redirect validation,
 * HEAD-first with Range GET fallback on 405/501, and guaranteed response body cancellation.
 */
export async function probePhotoUrl(rawUrl, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : PHOTO_PROBE_TIMEOUT_MS;
  const maxSubrequests = Number.isFinite(options.maxSubrequests) ? options.maxSubrequests : 4;
  const resToken = extractImageResolutionToken(rawUrl);

  const initialValidation = validateAllowedPhotoUrl(rawUrl);
  if (!initialValidation.ok) {
    return {
      url: String(rawUrl || '').trim(),
      ok: false,
      status: initialValidation.reason,
      http_status: null,
      content_type: null,
      content_length: null,
      width_hint: resToken.width_hint,
      low_res: resToken.quality === 'low',
      res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
      method_used: null,
      subrequests: 0,
      message: initialValidation.message
    };
  }

  let currentUrl = initialValidation.url;
  let subrequests = 0;
  let redirects = 0;
  let method = 'HEAD';
  let useRangeHeader = false;

  while (true) {
    if (subrequests >= maxSubrequests) {
      return {
        url: initialValidation.url,
        ok: false,
        status: 'network_error',
        http_status: null,
        content_type: null,
        content_length: null,
        width_hint: resToken.width_hint,
        low_res: resToken.quality === 'low',
        res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
        method_used: method,
        subrequests,
        message: 'Subrequest budget exhausted during URL probe.'
      };
    }

    const reqHeaders = useRangeHeader ? { Range: 'bytes=0-1023', Accept: 'image/*' } : { Accept: 'image/*' };
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

    let res = null;
    subrequests += 1;
    try {
      res = await fetchImpl(currentUrl, {
        method,
        redirect: 'manual',
        headers: reqHeaders,
        ...(signal ? { signal } : {})
      });
    } catch (fetchErr) {
      const name = String(fetchErr?.name || '');
      const msg = String(fetchErr?.message || '');
      const isTimeout = name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg);
      return {
        url: initialValidation.url,
        ok: false,
        status: isTimeout ? 'timeout' : 'network_error',
        http_status: null,
        content_type: null,
        content_length: null,
        width_hint: resToken.width_hint,
        low_res: resToken.quality === 'low',
        res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
        method_used: method,
        subrequests,
        message: isTimeout ? 'Image probe timed out.' : (msg || 'Network error while probing photo URL.')
      };
    }

    const httpStatus = Number(res?.status || 0);
    const locationHeader = res?.headers?.get?.('location') || null;
    const rawContentType = res?.headers?.get?.('content-type') || '';
    const contentLength = parseContentLengthBytes(res?.headers, httpStatus);

    // Always cancel response body so Worker connections never dangle
    try {
      await res?.body?.cancel?.();
    } catch (_) {}

    if (isRedirectStatus(httpStatus) && locationHeader) {
      if (redirects >= PHOTO_MAX_REDIRECTS) {
        return {
          url: initialValidation.url,
          ok: false,
          status: 'too_many_redirects',
          http_status: httpStatus,
          content_type: null,
          content_length: null,
          width_hint: resToken.width_hint,
          low_res: resToken.quality === 'low',
          res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
          method_used: method,
          subrequests,
          message: `Exceeded ${PHOTO_MAX_REDIRECTS} redirects.`
        };
      }
      let nextAbs;
      try {
        nextAbs = new URL(locationHeader, currentUrl).toString();
      } catch (_) {
        return {
          url: initialValidation.url,
          ok: false,
          status: 'invalid_url',
          http_status: httpStatus,
          content_type: null,
          content_length: null,
          width_hint: resToken.width_hint,
          low_res: resToken.quality === 'low',
          res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
          method_used: method,
          subrequests,
          message: 'Redirect target URL is malformed.'
        };
      }
      const redirectValidation = validateAllowedPhotoUrl(nextAbs);
      if (!redirectValidation.ok) {
        return {
          url: initialValidation.url,
          ok: false,
          status: redirectValidation.reason,
          http_status: httpStatus,
          content_type: null,
          content_length: null,
          width_hint: resToken.width_hint,
          low_res: resToken.quality === 'low',
          res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
          method_used: method,
          subrequests,
          message: `Blocked redirect: ${redirectValidation.message}`
        };
      }
      currentUrl = redirectValidation.url;
      redirects += 1;
      continue;
    }

    if (method === 'HEAD' && (httpStatus === 405 || httpStatus === 501) && subrequests < maxSubrequests) {
      method = 'GET';
      useRangeHeader = true;
      continue;
    }

    const mime = normalizeMimeType(rawContentType);
    const baseResult = {
      url: initialValidation.url,
      http_status: httpStatus,
      content_type: mime || null,
      content_length: contentLength,
      width_hint: resToken.width_hint,
      low_res: resToken.quality === 'low',
      res_warning: resToken.quality === 'medium' ? 'sub_1000' : null,
      method_used: useRangeHeader ? 'GET_RANGE' : method,
      subrequests
    };

    if (httpStatus === 403 || httpStatus === 429) {
      return {
        ...baseResult,
        ok: false,
        status: 'blocked_by_cdn',
        message: `CDN returned HTTP ${httpStatus}; could not verify image bytes.`
      };
    }

    if (httpStatus >= 400 || (httpStatus !== 200 && httpStatus !== 206)) {
      return {
        ...baseResult,
        ok: false,
        status: 'broken_http',
        message: `Image URL returned HTTP ${httpStatus}.`
      };
    }

    if (!ALLOWED_PHOTO_MIME_TYPES.has(mime)) {
      return {
        ...baseResult,
        ok: false,
        status: 'invalid_content_type',
        message: `Unexpected content-type "${mime || 'missing'}".`
      };
    }

    if (contentLength !== null && contentLength < PHOTO_MIN_BYTES) {
      return {
        ...baseResult,
        ok: false,
        status: 'tiny_file',
        message: `Image is only ${contentLength} bytes (< ${PHOTO_MIN_BYTES} byte minimum).`
      };
    }

    return {
      ...baseResult,
      ok: true,
      status: 'ok',
      message: resToken.quality === 'low'
        ? `Reachable, low resolution token (${resToken.width_hint}px).`
        : (resToken.quality === 'medium' ? `Reachable, sub-1000px token (${resToken.width_hint}px).` : 'OK')
    };
  }
}

/**
 * Summarizes probe outcomes into aggregate health_status and counts.
 */
export function summarizeProbeResults(results = []) {
  const list = Array.isArray(results) ? results : [];
  let healthy = 0;
  let broken = 0;
  let blocked = 0;
  let lowRes = 0;

  for (const r of list) {
    if (r?.ok) {
      healthy += 1;
      if (r.low_res) lowRes += 1;
    } else if (BROKEN_PROBE_STATUSES.has(r?.status)) {
      broken += 1;
    } else if (BLOCKED_PROBE_STATUSES.has(r?.status)) {
      blocked += 1;
    } else {
      broken += 1;
    }
  }

  let healthStatus = 'unchecked';
  if (list.length > 0) {
    if (broken > 0) healthStatus = 'broken';
    else if (blocked > 0) healthStatus = 'blocked';
    else if (lowRes > 0) healthStatus = 'warning';
    else healthStatus = 'ok';
  }

  return {
    health_status: healthStatus,
    total_urls_checked: list.length,
    healthy_url_count: healthy,
    broken_url_count: broken,
    blocked_url_count: blocked,
    low_res_url_count: lowRes
  };
}

function normalizeSnapshotImageField(snapshotImageUrls) {
  if (!snapshotImageUrls) return null;
  if (Array.isArray(snapshotImageUrls)) {
    const clean = snapshotImageUrls.filter(u => typeof u === 'string' && u.trim() !== '');
    return clean.length > 0 ? normalizePhotosForSnapshot(clean) : null;
  }
  if (typeof snapshotImageUrls === 'object') {
    const ordered = Array.isArray(snapshotImageUrls.ordered)
      ? snapshotImageUrls.ordered.filter(Boolean)
      : (Array.isArray(snapshotImageUrls.set) ? snapshotImageUrls.set.filter(Boolean) : []);
    const set = Array.isArray(snapshotImageUrls.set) && snapshotImageUrls.set.length > 0
      ? [...snapshotImageUrls.set].filter(Boolean).sort()
      : [...ordered].sort();
    const cover = snapshotImageUrls.cover || ordered[0] || null;
    if (!cover && set.length === 0) return null;
    return { cover, set, ordered: ordered.length > 0 ? ordered : set };
  }
  return null;
}

/**
 * Compares Outpost normalized photo set against ebay_sync_snapshots.ebay_snapshot_json.image_urls.
 * Suppresses false drift for outpost_primary_only (decision D3).
 */
export function computePhotoParity(outpostUrls = [], outpostSource = 'none', snapshotJson = null) {
  const outpostNorm = normalizePhotosForSnapshot(outpostUrls);
  const snap = safeParseJsonObject(snapshotJson);
  const ebayNorm = normalizeSnapshotImageField(snap?.image_urls);

  const outpostCount = outpostNorm.ordered.length;
  const ebayCount = ebayNorm ? ebayNorm.ordered.length : 0;

  if (!ebayNorm) {
    return {
      parity_status: 'unknown',
      outpost_photo_count: outpostCount,
      ebay_photo_count: 0,
      detail: {
        reason: 'No eBay snapshot image baseline available.',
        outpost_identities: outpostNorm.ordered,
        ebay_identities: []
      }
    };
  }

  if (outpostSource === 'outpost_primary_only' && ebayCount > 1) {
    return {
      parity_status: 'outpost_primary_only',
      outpost_photo_count: outpostCount,
      ebay_photo_count: ebayCount,
      detail: {
        reason: 'Outpost stores primary photo only; full multi-photo gallery is tracked on eBay snapshot.',
        outpost_identities: outpostNorm.ordered,
        ebay_identities: ebayNorm.ordered
      }
    };
  }

  const diff = describePhotoDiff(outpostNorm, ebayNorm);
  let parityStatus = 'matched';
  if (diff.cover_changed) parityStatus = 'cover_mismatch';
  else if (outpostCount !== ebayCount) parityStatus = 'count_mismatch';
  else if (diff.added.length > 0 || diff.removed.length > 0) parityStatus = 'set_mismatch';

  return {
    parity_status: parityStatus,
    outpost_photo_count: outpostCount,
    ebay_photo_count: ebayCount,
    detail: {
      added: diff.added,
      removed: diff.removed,
      cover_changed: diff.cover_changed,
      reordered_non_cover: diff.reordered_non_cover,
      outpost_identities: outpostNorm.ordered,
      ebay_identities: ebayNorm.ordered
    }
  };
}

function isBundlePair(a, b) {
  if (!a || !b) return false;
  return (a.bundle_parent_id && a.bundle_parent_id === b.id) ||
    (b.bundle_parent_id && b.bundle_parent_id === a.id);
}

/**
 * Finds duplicate primary photo identities across non-Sold, non-bundle items (decision D2).
 */
export function findDuplicatePrimaryPhotos(items = []) {
  const groups = new Map();
  for (const it of items) {
    if (!it || it.status === 'Sold') continue;
    if (it.bundle_parent_id) continue;
    const { primaryUrl } = extractItemPhotoUrls(it);
    if (!primaryUrl) continue;
    const identity = extractImageIdentity(primaryUrl);
    if (!identity) continue;
    if (!groups.has(identity)) groups.set(identity, []);
    groups.get(identity).push({
      item_id: it.id,
      sku: it.sku || null,
      item_name: it.item_name || null,
      status: it.status || null,
      ebay_listing_id: it.ebay_listing_id || null,
      bundle_parent_id: it.bundle_parent_id || null,
      primary_url: primaryUrl
    });
  }

  const duplicates = [];
  for (const [identity, members] of groups.entries()) {
    if (members.length < 2) continue;
    if (members.length === 2 && isBundlePair(members[0], members[1])) continue;
    duplicates.push({
      identity,
      items: members.map(({ bundle_parent_id: _, ...rest }) => rest)
    });
  }
  return duplicates;
}

/**
 * Validates human-in-the-loop visual review payload.
 * Never mutates auction_items.cert_number or auction_items.cert_verified.
 */
export function validateVisualReviewPayload(body = {}) {
  const visualStatus = String(body?.visual_status || '').trim();
  if (!VISUAL_STATUSES.includes(visualStatus)) {
    return {
      ok: false,
      error: `Invalid visual_status "${visualStatus}". Allowed: ${VISUAL_STATUSES.join(', ')}.`
    };
  }

  const rawChecklist = body?.checklist && typeof body.checklist === 'object' && !Array.isArray(body.checklist)
    ? body.checklist
    : {};
  const checklist = {};
  for (const key of CHECKLIST_KEYS) {
    const val = rawChecklist[key];
    checklist[key] = typeof val === 'boolean' ? val : null;
  }

  const reviewNotes = body?.review_notes != null ? String(body.review_notes).trim().slice(0, 1000) : '';
  if (visualStatus === 'mismatch_flagged' && reviewNotes.length < 3) {
    return {
      ok: false,
      error: 'Review notes (at least 3 characters) are required when flagging a mismatch.'
    };
  }

  const observedCert = body?.observed_cert_number != null
    ? String(body.observed_cert_number).trim().slice(0, 64)
    : '';

  return {
    ok: true,
    visual_status: visualStatus,
    checklist,
    observed_cert_number: observedCert || null,
    review_notes: reviewNotes || null
  };
}
