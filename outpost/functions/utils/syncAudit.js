/**
 * syncAudit.js - Append-only audit log writer, idempotency lookup, and history reader.
 *
 * Guarantees:
 *   - Actor is resolved strictly from authentication (never from request body).
 *   - Every external eBay write logs an `intent` row first, then an `outcome` row
 *     linked by the same `operation_id`.
 *   - Pure D1 writes use buildAuditStatement() inside env.DB.batch() so mutation +
 *     audit record commit atomically in a single SQLite transaction.
 *   - Survives item deletion: stores sku_snapshot and title_snapshot with no FK cascade.
 */

import { isMuseAuthRequest } from './guard.js';
import { toIsoUtc } from '../../src/utils/dateFormat.js';

/**
 * Resolves the canonical audit actor strictly from the authenticated request.
 * Never reads actor from request body or query params.
 *
 * @param {Request} request
 * @param {'jon_ui'|'system_job'|'ebay_webhook'} [fallback='jon_ui']
 * @returns {'jon_ui'|'muse_api'|'system_job'|'ebay_webhook'}
 */
export function resolveActor(request, fallback = 'jon_ui') {
  if (isMuseAuthRequest(request)) return 'muse_api';
  if (fallback === 'system_job' || fallback === 'ebay_webhook') return fallback;
  return 'jon_ui';
}

/** Generates a unique operation identifier linking intent + outcome audit entries. */
export function createOperationId(prefix = 'op') {
  return `${prefix}_${crypto.randomUUID()}`;
}

/** Generates a unique sync_audit row primary key. */
export function createAuditId() {
  return `aud_${crypto.randomUUID()}`;
}

/**
 * Captures eBay error details verbatim for the audit record.
 * Never strips errorId, message, longMessage, or HTTP status.
 */
export function extractEbayError(err) {
  if (!err) return null;
  const statusCode = Number(err.statusCode ?? err.ebay_http_status ?? err.status ?? 0) || null;
  const rawErrors = Array.isArray(err.ebayErrors)
    ? err.ebayErrors
    : (Array.isArray(err.ebay_errors) ? err.ebay_errors : []);
  const first = rawErrors[0] || {};
  const params = Array.isArray(first.parameters)
    ? first.parameters
    : (Array.isArray(err.parameters) ? err.parameters : []);
  const paramField = params.find(p => p && (p.value || (p.name && !/^\d+$/.test(String(p.name)))))?.value
    || params.find(p => p && p.name && !/^\d+$/.test(String(p.name)))?.name
    || null;
  return {
    http_status: statusCode,
    error_id: first.errorId ?? first.code ?? err.errorId ?? err.ebayErrorCode ?? err.code ?? null,
    domain: first.domain ?? err.domain ?? null,
    category: first.category ?? err.category ?? null,
    field: err.field || paramField || null,
    parameters: params,
    message: String(err.message || first.message || 'Unknown eBay error'),
    long_message: first.longMessage ? String(first.longMessage) : null,
    errors: rawErrors.slice(0, 10).map(e => ({
      errorId: e?.errorId ?? e?.code ?? null,
      domain: e?.domain ?? null,
      category: e?.category ?? null,
      message: e?.message ?? null,
      longMessage: e?.longMessage ?? null,
      parameters: Array.isArray(e?.parameters) ? e.parameters : []
    }))
  };
}

/** Builds a clean list of per-field change objects from a before/after snapshot pair. */
export function diffSnapshotsForAudit(beforeObj = {}, afterObj = {}, fields = null) {
  const keys = Array.isArray(fields) && fields.length > 0
    ? fields
    : Array.from(new Set([...Object.keys(beforeObj || {}), ...Object.keys(afterObj || {})]));
  const changes = [];
  for (const field of keys) {
    const before = beforeObj?.[field] ?? null;
    const after = afterObj?.[field] ?? null;
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changes.push({ field, before, after });
  }
  return changes;
}

const INSERT_AUDIT_SQL = `
  INSERT INTO sync_audit (
    id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
    actor, operation, direction, route,
    ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
    preview_token, idempotency_key, payload_hash,
    changes_json, result, ebay_error_json,
    reversible, irreversible_reason, undo_of, notes, created_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?, datetime('now')
  )
`;

/**
 * Returns a prepared D1 statement for inserting an immutable sync_audit row.
 * Designed to run inside env.DB.batch([...mutationStmts, auditStmt]) for atomic commits.
 */
export function buildAuditStatement(db, entry = {}) {
  const id = entry.id || createAuditId();
  const operationId = entry.operation_id || createOperationId();
  const phase = entry.phase || 'single';
  const item = entry.item || null;
  const changesJson = typeof entry.changes_json === 'string'
    ? entry.changes_json
    : JSON.stringify(Array.isArray(entry.changes) ? entry.changes : []);
  const ebayErrorJson = entry.ebay_error == null
    ? (typeof entry.ebay_error_json === 'string' ? entry.ebay_error_json : null)
    : JSON.stringify(entry.ebay_error);

  const reversible = entry.reversible ? 1 : 0;
  const irreversibleReason = reversible ? null : (entry.irreversible_reason || null);

  return db.prepare(INSERT_AUDIT_SQL).bind(
    id,
    operationId,
    phase,
    String(entry.user_id || ''),
    entry.item_id ?? item?.id ?? null,
    entry.sku_snapshot ?? item?.sku ?? null,
    entry.title_snapshot ?? item?.item_name ?? null,
    entry.actor || 'jon_ui',
    entry.operation || 'local_edit',
    entry.direction || 'local_only',
    entry.route || null,
    entry.ebay_listing_id ?? item?.ebay_listing_id ?? null,
    entry.ebay_offer_id ?? item?.ebay_offer_id ?? null,
    entry.ebay_inventory_sku ?? item?.ebay_inventory_sku ?? null,
    entry.preview_token || null,
    entry.idempotency_key ? String(entry.idempotency_key).trim().slice(0, 200) : null,
    entry.payload_hash || null,
    changesJson,
    entry.result || 'applied',
    ebayErrorJson,
    reversible,
    irreversibleReason,
    entry.undo_of || null,
    entry.notes ? String(entry.notes).slice(0, 1000) : null
  );
}

/**
 * Immediately inserts a single append-only sync_audit record.
 * Required for `intent` rows before external eBay writes and for standalone error/conflict logs.
 */
export async function writeSyncAudit(env, entry = {}) {
  if (!env?.DB) return { id: null, operation_id: entry.operation_id || createOperationId() };
  const id = entry.id || createAuditId();
  const operationId = entry.operation_id || createOperationId();
  const stmt = buildAuditStatement(env.DB, { ...entry, id, operation_id: operationId });
  await stmt.run();
  return { id, operation_id: operationId };
}

/**
 * Best-effort audit insert for non-fatal side routes where failing audit must not crash responses.
 * Do NOT use this for intent rows before eBay writes or core mutation commits.
 */
export async function writeSyncAuditSafe(env, entry = {}) {
  try {
    return await writeSyncAudit(env, entry);
  } catch (e) {
    console.warn('[syncAudit] safe write skipped:', e?.message || e);
    return { id: null, operation_id: entry.operation_id || null };
  }
}

/**
 * Checks whether an idempotency key has already been used for (user_id, operation).
 * Enforces payload_hash match: same key + different payload => status 'mismatch' (HTTP 409).
 */
export async function findIdempotentAudit(env, userId, operation, idempotencyKey, payloadHash) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.DB || !userId || !operation || !cleanKey) return { status: 'none' };

  let rows = [];
  try {
    const res = await env.DB.prepare(`
      SELECT *
      FROM sync_audit
      WHERE user_id = ? AND operation = ? AND idempotency_key = ?
      ORDER BY CASE phase WHEN 'outcome' THEN 1 WHEN 'single' THEN 2 ELSE 3 END ASC, created_at DESC
      LIMIT 5
    `).bind(userId, operation, cleanKey).all();
    rows = res?.results || [];
  } catch (e) {
    // Missing table during early tests or unmigrated DB: treat as no prior replay
    if (/no such table/i.test(String(e?.message || ''))) return { status: 'none' };
    throw e;
  }

  if (rows.length === 0) return { status: 'none' };

  const primary = rows[0];
  if (payloadHash && primary.payload_hash && primary.payload_hash !== payloadHash) {
    return { status: 'mismatch', row: primary };
  }

  const finalRow = rows.find(r => r.phase === 'outcome' || r.phase === 'single');
  if (finalRow) {
    if (finalRow.result === 'applied' || finalRow.result === 'no_changes') {
      return { status: 'replay', row: finalRow };
    }
    return { status: 'previous_failed', row: finalRow };
  }

  return { status: 'in_progress', row: primary };
}

function hydrateAuditRow(row) {
  if (!row) return null;
  let changes = [];
  let ebayError = null;
  try { changes = JSON.parse(row.changes_json || '[]'); } catch (_) { changes = []; }
  try { ebayError = row.ebay_error_json ? JSON.parse(row.ebay_error_json) : null; } catch (_) { ebayError = null; }
  return {
    ...row,
    created_at: toIsoUtc(row.created_at) || row.created_at,
    changes: Array.isArray(changes) ? changes : [],
    ebay_error: ebayError,
    reversible: Boolean(row.reversible)
  };
}

/**
 * Checks whether an operation has already been successfully undone by a later undo audit row.
 */
export async function findUndoRecordForOperation(db, userId, operationId) {
  if (!db || !userId || !operationId) return null;
  const row = await db.prepare(`
    SELECT operation_id, created_at, actor
    FROM sync_audit
    WHERE user_id = ? AND undo_of = ? AND phase IN ('outcome', 'single') AND result = 'applied'
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(userId, operationId).first();
  return row || null;
}

/**
 * Lists audit entries for a single item (most recent first), annotating `undone_by`.
 */
export async function getItemHistory(db, userId, itemId, { actor = '', direction = '', operation = '', limit = 100 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
  const actorFilter = String(actor || '');
  const directionFilter = String(direction || '');
  const operationFilter = String(operation || '');

  const res = await db.prepare(`
    SELECT * FROM sync_audit
    WHERE user_id = ? AND item_id = ?
      AND (? = '' OR actor = ?)
      AND (? = '' OR direction = ?)
      AND (? = '' OR operation = ?)
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `).bind(
    userId, itemId,
    actorFilter, actorFilter,
    directionFilter, directionFilter,
    operationFilter, operationFilter,
    safeLimit
  ).all();

  const rows = (res?.results || []).map(hydrateAuditRow);
  const undoneMap = new Map();
  const undoneRes = await db.prepare(`
    SELECT undo_of, operation_id, created_at
    FROM sync_audit
    WHERE user_id = ? AND undo_of IS NOT NULL AND phase IN ('outcome', 'single') AND result = 'applied'
  `).bind(userId).all().catch(() => ({ results: [] }));
  for (const r of (undoneRes?.results || [])) {
    if (!undoneMap.has(r.undo_of)) undoneMap.set(r.undo_of, r);
  }

  return rows.map(row => ({
    ...row,
    already_undone: undoneMap.has(row.operation_id),
    undone_by: undoneMap.get(row.operation_id)?.operation_id || null
  }));
}

/**
 * Lists global recent activity across all items (survives item deletion).
 */
export async function getGlobalActivity(db, userId, { actor = '', direction = '', operation = '', itemId = '', limit = 100, offset = 0 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const actorFilter = String(actor || '');
  const directionFilter = String(direction || '');
  const operationFilter = String(operation || '');
  const itemFilter = String(itemId || '');

  const res = await db.prepare(`
    SELECT * FROM sync_audit
    WHERE user_id = ?
      AND (? = '' OR actor = ?)
      AND (? = '' OR direction = ?)
      AND (? = '' OR operation = ?)
      AND (? = '' OR item_id = ?)
    ORDER BY created_at DESC, rowid DESC
    LIMIT ? OFFSET ?
  `).bind(
    userId,
    actorFilter, actorFilter,
    directionFilter, directionFilter,
    operationFilter, operationFilter,
    itemFilter, itemFilter,
    safeLimit, safeOffset
  ).all();

  const countRow = await db.prepare(`
    SELECT COUNT(*) AS total FROM sync_audit
    WHERE user_id = ?
      AND (? = '' OR actor = ?)
      AND (? = '' OR direction = ?)
      AND (? = '' OR operation = ?)
      AND (? = '' OR item_id = ?)
  `).bind(
    userId,
    actorFilter, actorFilter,
    directionFilter, directionFilter,
    operationFilter, operationFilter,
    itemFilter, itemFilter
  ).first();

  const undoneRes = await db.prepare(`
    SELECT undo_of, operation_id
    FROM sync_audit
    WHERE user_id = ? AND undo_of IS NOT NULL AND phase IN ('outcome', 'single') AND result = 'applied'
  `).bind(userId).all().catch(() => ({ results: [] }));
  const undoneMap = new Map();
  for (const r of (undoneRes?.results || [])) {
    if (!undoneMap.has(r.undo_of)) undoneMap.set(r.undo_of, r.operation_id);
  }

  return {
    records: (res?.results || []).map(hydrateAuditRow).map(r => ({
      ...r,
      already_undone: undoneMap.has(r.operation_id),
      undone_by: undoneMap.get(r.operation_id) || null
    })),
    total: Number(countRow?.total || 0),
    limit: safeLimit,
    offset: safeOffset
  };
}

/**
 * Loads the primary reversible outcome/single row for an operation_id.
 */
export async function getAuditOperation(db, userId, operationId) {
  if (!db || !userId || !operationId) return null;
  const row = await db.prepare(`
    SELECT * FROM sync_audit
    WHERE user_id = ? AND operation_id = ? AND phase IN ('outcome', 'single')
    ORDER BY CASE phase WHEN 'outcome' THEN 1 ELSE 2 END ASC, created_at DESC
    LIMIT 1
  `).bind(userId, operationId).first();
  return hydrateAuditRow(row);
}

/**
 * Helper to fetch an idempotency key from body or HTTP header.
 */
export function extractIdempotencyKey(request, body = {}) {
  const fromBody = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
  if (fromBody) return fromBody.slice(0, 200);
  const fromHeader = (
    request?.headers?.get('Idempotency-Key') ||
    request?.headers?.get('X-Idempotency-Key') ||
    ''
  ).trim();
  return fromHeader ? fromHeader.slice(0, 200) : null;
}
