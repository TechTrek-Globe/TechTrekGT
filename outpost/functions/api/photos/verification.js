/**
 * verification.js - Recommendation #5 Photo Verification API handlers.
 *
 * Routes:
 *   GET  /api/photos/summary          (0 subrequests, pure D1 read)
 *   POST /api/items/:id/photo-verify  (max 12 URLs, hard 16-subrequest ceiling)
 *   PUT  /api/items/:id/photo-review  (0 subrequests, human-in-the-loop review)
 *   POST /api/photos/verify-batch     (primary_only default true, max 10 items, 25 subreq, 5m cooldown)
 *
 * Strict invariants:
 *   - Positional ? SQLite bindings only, env.DB.batch() atomic writes.
 *   - Strict column isolation on 1:1 item_photo_verifications upserts:
 *     photo-verify NEVER touches visual review columns;
 *     photo-review NEVER touches health/parity columns or auction_items.cert_number/cert_verified.
 *   - Zero Trading XML, zero automatic photo deletion, zero automatic eBay uploads.
 */

import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, buildAuditStatement } from '../../utils/syncAudit.js';
import { extractImageIdentity } from '../../utils/syncSnapshot.js';
import {
  PHOTO_SINGLE_MAX_URLS,
  PHOTO_SINGLE_SUBREQUEST_CEILING,
  PHOTO_BATCH_MAX_ITEMS,
  PHOTO_BATCH_SUBREQUEST_CEILING,
  PHOTO_BATCH_COOLDOWN_MS,
  extractItemPhotoUrls,
  probePhotoUrl,
  summarizeProbeResults,
  computePhotoParity,
  findDuplicatePrimaryPhotos,
  reconstructEbayDisplayUrl,
  validateVisualReviewPayload
} from '../../utils/photoVerification.js';

const lastBatchVerifyByUser = new Map();

/** Exported strictly for unit tests to reset in-memory batch cooldown. */
export function _resetPhotoBatchCooldownForTests() {
  lastBatchVerifyByUser.clear();
}

function safeJsonParse(raw, fallback = null) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function parseItemId(context, body = null) {
  const fromParams = context?.params?.id;
  if (fromParams) return String(fromParams).trim();
  const reqUrl = context?.request?.url;
  if (reqUrl) {
    try {
      const m = new URL(reqUrl).pathname.match(/\/api\/items\/([^/]+)\/photo-(?:verify|review)$/i);
      if (m && m[1]) return decodeURIComponent(m[1]).trim();
    } catch (_) {}
  }
  return body?.item_id ? String(body.item_id).trim() : '';
}

function extractEbayDisplayPhotos(snapshotJson) {
  const snap = safeJsonParse(snapshotJson, null);
  const rawField = snap?.image_urls;
  if (!rawField) return [];
  const entries = Array.isArray(rawField)
    ? rawField
    : (Array.isArray(rawField.ordered) ? rawField.ordered : (Array.isArray(rawField.set) ? rawField.set : []));
  return entries.map(token => {
    const str = String(token || '').trim();
    if (!str) return null;
    if (/^https:\/\//i.test(str)) {
      return { identity: extractImageIdentity(str) || str, display_url: str };
    }
    return { identity: str, display_url: reconstructEbayDisplayUrl(str) };
  }).filter(Boolean);
}

function formatVerificationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    item_id: row.item_id,
    health_status: row.health_status || 'unchecked',
    total_urls_checked: Number(row.total_urls_checked || 0),
    healthy_url_count: Number(row.healthy_url_count || 0),
    broken_url_count: Number(row.broken_url_count || 0),
    blocked_url_count: Number(row.blocked_url_count || 0),
    low_res_url_count: Number(row.low_res_url_count || 0),
    url_results: safeJsonParse(row.url_results_json, []),
    primary_photo_identity: row.primary_photo_identity || null,
    parity_status: row.parity_status || 'unknown',
    outpost_photo_count: Number(row.outpost_photo_count || 0),
    ebay_photo_count: Number(row.ebay_photo_count || 0),
    parity_detail: safeJsonParse(row.parity_detail_json, {}),
    visual_status: row.visual_status || 'unverified',
    checklist: safeJsonParse(row.checklist_json, {}),
    observed_cert_number: row.observed_cert_number || null,
    review_notes: row.review_notes || null,
    health_subrequest_count: Number(row.health_subrequest_count || 0),
    health_checked_at: row.health_checked_at || null,
    health_checked_by: row.health_checked_by || null,
    visual_reviewed_at: row.visual_reviewed_at || null,
    visual_reviewed_by: row.visual_reviewed_by || null,
    updated_at: row.updated_at || null
  };
}

function buildHealthUpsertStatement(db, userId, itemId, record) {
  const rowId = `pv_${itemId}`;
  return db.prepare(`
    INSERT INTO item_photo_verifications (
      id, user_id, item_id,
      health_status, total_urls_checked, healthy_url_count, broken_url_count,
      blocked_url_count, low_res_url_count, url_results_json,
      primary_photo_identity, parity_status, outpost_photo_count, ebay_photo_count,
      parity_detail_json, health_subrequest_count, health_checked_at, health_checked_by,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, item_id) DO UPDATE SET
      health_status = excluded.health_status,
      total_urls_checked = excluded.total_urls_checked,
      healthy_url_count = excluded.healthy_url_count,
      broken_url_count = excluded.broken_url_count,
      blocked_url_count = excluded.blocked_url_count,
      low_res_url_count = excluded.low_res_url_count,
      url_results_json = excluded.url_results_json,
      primary_photo_identity = excluded.primary_photo_identity,
      parity_status = excluded.parity_status,
      outpost_photo_count = excluded.outpost_photo_count,
      ebay_photo_count = excluded.ebay_photo_count,
      parity_detail_json = excluded.parity_detail_json,
      health_subrequest_count = excluded.health_subrequest_count,
      health_checked_at = excluded.health_checked_at,
      health_checked_by = excluded.health_checked_by,
      updated_at = datetime('now')
  `).bind(
    rowId,
    userId,
    itemId,
    record.health_status,
    record.total_urls_checked,
    record.healthy_url_count,
    record.broken_url_count,
    record.blocked_url_count,
    record.low_res_url_count,
    JSON.stringify(record.url_results || []),
    record.primary_photo_identity || null,
    record.parity_status,
    record.outpost_photo_count,
    record.ebay_photo_count,
    JSON.stringify(record.parity_detail || {}),
    record.health_subrequest_count,
    record.health_checked_at,
    record.health_checked_by
  );
}

function buildVisualReviewUpsertStatement(db, userId, itemId, review) {
  const rowId = `pv_${itemId}`;
  return db.prepare(`
    INSERT INTO item_photo_verifications (
      id, user_id, item_id,
      visual_status, checklist_json, observed_cert_number, review_notes,
      visual_reviewed_at, visual_reviewed_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, item_id) DO UPDATE SET
      visual_status = excluded.visual_status,
      checklist_json = excluded.checklist_json,
      observed_cert_number = excluded.observed_cert_number,
      review_notes = excluded.review_notes,
      visual_reviewed_at = excluded.visual_reviewed_at,
      visual_reviewed_by = excluded.visual_reviewed_by,
      updated_at = datetime('now')
  `).bind(
    rowId,
    userId,
    itemId,
    review.visual_status,
    JSON.stringify(review.checklist || {}),
    review.observed_cert_number || null,
    review.review_notes || null,
    review.visual_reviewed_at,
    review.visual_reviewed_by
  );
}

async function runSingleItemHealthProbe(item, snapshotJson, options = {}) {
  const {
    primaryOnly = false,
    maxUrls = PHOTO_SINGLE_MAX_URLS,
    maxSubrequests = PHOTO_SINGLE_SUBREQUEST_CEILING,
    fetchImpl = fetch,
    actor = 'jon_ui'
  } = options;

  const { primaryUrl, allUrls, source } = extractItemPhotoUrls(item);
  const candidateUrls = primaryOnly ? (primaryUrl ? [primaryUrl] : []) : allUrls;
  const targetUrls = candidateUrls.slice(0, maxUrls);
  const skippedUrls = candidateUrls.slice(maxUrls);

  const results = [];
  let subrequestCount = 0;

  for (const url of targetUrls) {
    const remaining = maxSubrequests - subrequestCount;
    if (remaining <= 0) {
      skippedUrls.push(url);
      continue;
    }
    const probeRes = await probePhotoUrl(url, {
      fetchImpl,
      maxSubrequests: Math.min(4, remaining)
    });
    subrequestCount += Number(probeRes.subrequests || 0);
    results.push(probeRes);
  }

  const summary = summarizeProbeResults(results);
  const parity = computePhotoParity(allUrls, source, snapshotJson);
  const primaryIdentity = primaryUrl ? extractImageIdentity(primaryUrl) : null;
  const nowIso = new Date().toISOString().replace(/\.000Z$/, 'Z');

  return {
    ...summary,
    url_results: results,
    skipped_urls: skippedUrls,
    primary_photo_identity: primaryIdentity,
    parity_status: parity.parity_status,
    outpost_photo_count: parity.outpost_photo_count,
    ebay_photo_count: parity.ebay_photo_count,
    parity_detail: parity.detail,
    health_subrequest_count: subrequestCount,
    health_checked_at: nowIso,
    health_checked_by: actor
  };
}

/**
 * GET /api/photos/summary
 * Optional ?item_id=<id> returns detailed item view with side-by-side Outpost vs eBay photos.
 * Pure D1 read: 0 subrequests.
 */
export async function onRequestSummaryGet(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const userId = payload.userId;
    const url = new URL(request.url);
    const itemId = String(url.searchParams.get('item_id') || '').trim();

    if (itemId) {
      const item = await env.DB.prepare(
        `SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes,
                authenticator, cert_number, cert_verified, cert_verified_at, bundle_parent_id
         FROM auction_items WHERE id = ? AND user_id = ? LIMIT 1`
      ).bind(itemId, userId).first();
      if (!item) return err('Item not found', 404);

      let verifRow = null;
      let tableAvailable = true;
      try {
        verifRow = await env.DB.prepare(
          'SELECT * FROM item_photo_verifications WHERE user_id = ? AND item_id = ? LIMIT 1'
        ).bind(userId, itemId).first();
      } catch (e) {
        if (String(e?.message || '').includes('no such table')) tableAvailable = false;
        else throw e;
      }

      let snapJson = null;
      try {
        const snap = await env.DB.prepare(
          'SELECT ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ? LIMIT 1'
        ).bind(userId, itemId).first();
        snapJson = snap?.ebay_snapshot_json || null;
      } catch (_) {}

      const { primaryUrl, allUrls, source } = extractItemPhotoUrls(item);
      const liveParity = computePhotoParity(allUrls, source, snapJson);
      const ebayPhotos = extractEbayDisplayPhotos(snapJson);

      return ok({
        item_id: item.id,
        table_available: tableAvailable,
        verification: formatVerificationRow(verifRow),
        outpost_photos: allUrls.map((u, idx) => ({
          url: u,
          identity: extractImageIdentity(u),
          is_primary: idx === 0
        })),
        outpost_primary_url: primaryUrl,
        outpost_source: source,
        ebay_photos: ebayPhotos,
        live_parity: liveParity,
        subrequest_count: 0
      });
    }

    // Portfolio summary
    const itemsRes = await env.DB.prepare(
      `SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id
       FROM auction_items WHERE user_id = ? AND status != 'Sold'`
    ).bind(userId).all();
    const activeItems = itemsRes?.results || [];

    let verifRows = [];
    let tableAvailable = true;
    try {
      const vRes = await env.DB.prepare(
        'SELECT * FROM item_photo_verifications WHERE user_id = ?'
      ).bind(userId).all();
      verifRows = vRes?.results || [];
    } catch (e) {
      if (String(e?.message || '').includes('no such table')) tableAvailable = false;
      else throw e;
    }

    const verifByItem = new Map();
    for (const r of verifRows) verifByItem.set(r.item_id, r);

    const dupGroups = findDuplicatePrimaryPhotos(activeItems);
    const counts = {
      total_active_items: activeItems.length,
      checked: 0,
      unchecked: 0,
      ok: 0,
      warning: 0,
      broken: 0,
      blocked: 0,
      parity_drift: 0,
      visual_verified: 0,
      mismatch_flagged: 0,
      duplicate_groups: dupGroups.length
    };
    const byItemId = {};

    for (const it of activeItems) {
      const vr = verifByItem.get(it.id);
      if (!vr || vr.health_status === 'unchecked') {
        counts.unchecked += 1;
      } else {
        counts.checked += 1;
        if (vr.health_status === 'ok') counts.ok += 1;
        else if (vr.health_status === 'warning') counts.warning += 1;
        else if (vr.health_status === 'broken') counts.broken += 1;
        else if (vr.health_status === 'blocked') counts.blocked += 1;
      }
      if (vr && ['cover_mismatch', 'count_mismatch', 'set_mismatch'].includes(vr.parity_status)) {
        counts.parity_drift += 1;
      }
      if (vr?.visual_status === 'verified') counts.visual_verified += 1;
      if (vr?.visual_status === 'mismatch_flagged') counts.mismatch_flagged += 1;

      if (vr) {
        byItemId[it.id] = {
          health_status: vr.health_status || 'unchecked',
          broken_url_count: Number(vr.broken_url_count || 0),
          low_res_url_count: Number(vr.low_res_url_count || 0),
          parity_status: vr.parity_status || 'unknown',
          visual_status: vr.visual_status || 'unverified',
          health_checked_at: vr.health_checked_at || null,
          visual_reviewed_at: vr.visual_reviewed_at || null
        };
      }
    }

    return ok({
      table_available: tableAvailable,
      counts,
      duplicate_groups: dupGroups,
      by_item_id: byItemId,
      subrequest_count: 0
    });
  });
}

/**
 * POST /api/items/:id/photo-verify
 * Single-item bounded URL health & parity check.
 * NEVER modifies visual review columns or auction_items fields.
 */
export async function onRequestVerifyItemPost(context, deps = {}) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const userId = payload.userId;
    const itemId = parseItemId(context);
    if (!itemId) return err('Missing item ID', 400);

    const item = await env.DB.prepare(
      `SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id
       FROM auction_items WHERE id = ? AND user_id = ? LIMIT 1`
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    let snapJson = null;
    try {
      const snap = await env.DB.prepare(
        'SELECT ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ? LIMIT 1'
      ).bind(userId, itemId).first();
      snapJson = snap?.ebay_snapshot_json || null;
    } catch (_) {}

    const record = await runSingleItemHealthProbe(item, snapJson, {
      primaryOnly: false,
      maxUrls: PHOTO_SINGLE_MAX_URLS,
      maxSubrequests: PHOTO_SINGLE_SUBREQUEST_CEILING,
      fetchImpl: deps.fetchImpl || fetch,
      actor
    });

    const opId = createOperationId('phv');
    const stmts = [
      buildHealthUpsertStatement(env.DB, userId, item.id, record),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PHOTO_HEALTH_CHECKED,
        direction: 'read_only',
        route: 'POST /api/items/:id/photo-verify',
        changes: [
          { field: 'health_status', before: null, after: record.health_status },
          { field: 'parity_status', before: null, after: record.parity_status }
        ],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Read-only photo probe metadata; no item or eBay fields changed.'
      })
    ];

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }

    const updatedRow = await env.DB.prepare(
      'SELECT * FROM item_photo_verifications WHERE user_id = ? AND item_id = ? LIMIT 1'
    ).bind(userId, item.id).first();

    return ok({
      verification: formatVerificationRow(updatedRow) || record,
      skipped_urls: record.skipped_urls,
      subrequest_count: record.health_subrequest_count,
      subrequest_ceiling: PHOTO_SINGLE_SUBREQUEST_CEILING,
      operation_id: opId
    });
  });
}

/**
 * PUT /api/items/:id/photo-review
 * Human-in-the-loop memorabilia / hologram visual checklist update.
 * NEVER modifies health/parity columns or auction_items.cert_number / cert_verified.
 */
export async function onRequestReviewItemPut(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const userId = payload.userId;
    const body = await request.json().catch(() => ({}));
    const itemId = parseItemId(context, body);
    if (!itemId) return err('Missing item ID', 400);

    const validated = validateVisualReviewPayload(body);
    if (!validated.ok) return err(validated.error, 400);

    const item = await env.DB.prepare(
      `SELECT id, sku, item_name, status, ebay_listing_id, cert_number, authenticator, cert_verified
       FROM auction_items WHERE id = ? AND user_id = ? LIMIT 1`
    ).bind(itemId, userId).first();
    if (!item) return err('Item not found', 404);

    let prevRow = null;
    try {
      prevRow = await env.DB.prepare(
        'SELECT visual_status, observed_cert_number, review_notes FROM item_photo_verifications WHERE user_id = ? AND item_id = ? LIMIT 1'
      ).bind(userId, item.id).first();
    } catch (_) {}

    const nowIso = new Date().toISOString().replace(/\.000Z$/, 'Z');
    const review = {
      visual_status: validated.visual_status,
      checklist: validated.checklist,
      observed_cert_number: validated.observed_cert_number,
      review_notes: validated.review_notes,
      visual_reviewed_at: nowIso,
      visual_reviewed_by: actor
    };

    const opId = createOperationId('phr');
    const stmts = [
      buildVisualReviewUpsertStatement(env.DB, userId, item.id, review),
      buildAuditStatement(env.DB, {
        operation_id: opId,
        phase: 'single',
        user_id: userId,
        item,
        actor,
        operation: SYNC_OPERATIONS.PHOTO_REVIEW_UPDATED,
        direction: 'local_only',
        route: 'PUT /api/items/:id/photo-review',
        changes: [
          { field: 'visual_status', before: prevRow?.visual_status || 'unverified', after: review.visual_status },
          { field: 'observed_cert_number', before: prevRow?.observed_cert_number || null, after: review.observed_cert_number }
        ],
        result: 'applied',
        reversible: false,
        irreversible_reason: 'Human visual review note; auction_items.cert_number and cert_verified were not modified.'
      })
    ];

    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(stmts);
    } else {
      for (const s of stmts) await s.run();
    }

    const updatedRow = await env.DB.prepare(
      'SELECT * FROM item_photo_verifications WHERE user_id = ? AND item_id = ? LIMIT 1'
    ).bind(userId, item.id).first();

    return ok({
      verification: formatVerificationRow(updatedRow) || { item_id: item.id, ...review },
      record_cert_number: item.cert_number || null,
      record_cert_verified: Boolean(Number(item.cert_verified || 0)),
      operation_id: opId,
      subrequest_count: 0
    });
  });
}

/**
 * POST /api/photos/verify-batch
 * Bounded batch photo health sweep (default primary_only: true, max 10 items, 25 subrequests, 5m cooldown).
 */
export async function onRequestVerifyBatchPost(context, deps = {}) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);
    const actor = resolveActor(request);
    const userId = payload.userId;
    const body = await request.json().catch(() => ({}));

    const force = Boolean(body.force);
    const primaryOnly = body.primary_only !== undefined ? Boolean(body.primary_only) : true;
    const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
    const lastMs = lastBatchVerifyByUser.get(userId) || 0;
    if (!force && lastMs > 0 && nowMs - lastMs < PHOTO_BATCH_COOLDOWN_MS) {
      const retryAfter = Math.ceil((PHOTO_BATCH_COOLDOWN_MS - (nowMs - lastMs)) / 1000);
      return err(`Batch photo check cooldown active. Retry in ${retryAfter}s or pass force: true.`, 429, {
        code: 'BATCH_COOLDOWN_ACTIVE',
        retry_after_seconds: retryAfter
      });
    }

    const explicitIds = Array.isArray(body.item_ids)
      ? body.item_ids.map(x => String(x || '').trim()).filter(Boolean).slice(0, PHOTO_BATCH_MAX_ITEMS)
      : null;

    let candidates = [];
    if (explicitIds && explicitIds.length > 0) {
      const idSet = new Set(explicitIds);
      const res = await env.DB.prepare(
        `SELECT id, sku, item_name, status, ebay_listing_id, image_url, attributes, bundle_parent_id
         FROM auction_items WHERE user_id = ? AND status != 'Sold'`
      ).bind(userId).all();
      candidates = (res?.results || []).filter(r => idSet.has(r.id)).slice(0, PHOTO_BATCH_MAX_ITEMS);
    } else {
      const res = await env.DB.prepare(
        `SELECT i.id, i.sku, i.item_name, i.status, i.ebay_listing_id, i.image_url, i.attributes, i.bundle_parent_id,
                pv.health_checked_at
         FROM auction_items i
         LEFT JOIN item_photo_verifications pv ON pv.user_id = i.user_id AND pv.item_id = i.id
         WHERE i.user_id = ? AND i.status IN ('Listed', 'Available')
         ORDER BY CASE WHEN pv.health_checked_at IS NULL THEN 0 ELSE 1 END ASC, pv.health_checked_at ASC
         LIMIT ?`
      ).bind(userId, PHOTO_BATCH_MAX_ITEMS).all();
      candidates = res?.results || [];
    }

    // Load baseline snapshots for selected items in one static query (CRIT-001 compliant)
    const snapByItem = new Map();
    if (candidates.length > 0) {
      try {
        const idSet = new Set(candidates.map(c => c.id));
        const sRes = await env.DB.prepare(
          'SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ?'
        ).bind(userId).all();
        for (const r of sRes?.results || []) {
          if (idSet.has(r.item_id)) snapByItem.set(r.item_id, r.ebay_snapshot_json);
        }
      } catch (_) {}
    }

    lastBatchVerifyByUser.set(userId, nowMs);

    const results = [];
    const skippedBudget = [];
    const upsertStmts = [];
    let totalSubreqs = 0;
    let brokenFound = 0;
    let blockedFound = 0;

    for (const item of candidates) {
      const remaining = PHOTO_BATCH_SUBREQUEST_CEILING - totalSubreqs;
      if (remaining < 2 && results.length > 0) {
        skippedBudget.push({ item_id: item.id, sku: item.sku || null, reason: 'subrequest_budget' });
        continue;
      }
      const record = await runSingleItemHealthProbe(item, snapByItem.get(item.id) || null, {
        primaryOnly,
        maxUrls: primaryOnly ? 1 : PHOTO_SINGLE_MAX_URLS,
        maxSubrequests: Math.min(4, Math.max(1, remaining)),
        fetchImpl: deps.fetchImpl || fetch,
        actor
      });
      totalSubreqs += Number(record.health_subrequest_count || 0);
      if (record.health_status === 'broken') brokenFound += 1;
      if (record.health_status === 'blocked') blockedFound += 1;

      upsertStmts.push(buildHealthUpsertStatement(env.DB, userId, item.id, record));
      results.push({
        item_id: item.id,
        sku: item.sku || null,
        health_status: record.health_status,
        parity_status: record.parity_status,
        broken_url_count: record.broken_url_count,
        low_res_url_count: record.low_res_url_count,
        subrequest_count: record.health_subrequest_count
      });
    }

    const opId = createOperationId('phb');
    const auditStmt = buildAuditStatement(env.DB, {
      operation_id: opId,
      phase: 'single',
      user_id: userId,
      actor,
      operation: SYNC_OPERATIONS.PHOTO_HEALTH_BATCH_CHECKED,
      direction: 'read_only',
      route: 'POST /api/photos/verify-batch',
      changes: [
        { field: 'checked_count', before: 0, after: results.length },
        { field: 'broken_found', before: 0, after: brokenFound }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Read-only batch photo probe metadata; no item or eBay fields changed.'
    });

    const batchStmts = [...upsertStmts, auditStmt];
    if (typeof env.DB.batch === 'function') {
      await env.DB.batch(batchStmts);
    } else {
      for (const s of batchStmts) await s.run();
    }

    return ok({
      primary_only: primaryOnly,
      checked: results.length,
      broken_found: brokenFound,
      blocked_found: blockedFound,
      skipped_budget: skippedBudget,
      results,
      subrequest_count: totalSubreqs,
      subrequest_ceiling: PHOTO_BATCH_SUBREQUEST_CEILING,
      operation_id: opId
    });
  });
}
