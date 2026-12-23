/**
 * Finance OS MUSE API append-only audit log + idempotency lookup.
 * Mirrors Outpost syncAudit.js conventions:
 *   - actor resolved strictly from auth (isMuseAuthRequest)
 *   - idempotency_key + payload_hash drive replay (same) vs 409 (mismatch)
 *   - audit rows written atomically inside env.DB.batch([...])
 */
import { isMuseAuthRequest } from './auth.js';

export function createAuditId() {
  return `fia_${crypto.randomUUID()}`;
}

export function createOperationId() {
  return `fop_${crypto.randomUUID()}`;
}

export function resolveActor(request) {
  return isMuseAuthRequest(request) ? 'muse_api' : 'jon_ui';
}

/** Extract idempotency key from body or HTTP header (Idempotency-Key / X-Idempotency-Key). */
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

export async function hashPayload(payload) {
  try {
    const str = JSON.stringify(payload === undefined ? null : payload);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

const INSERT_AUDIT_SQL = `
  INSERT INTO finance_api_audit (
    id, ledger_id, user_id, api_key_id, actor, operation, endpoint,
    record_ids_json, before_json, after_json, reason, idempotency_key, payload_hash,
    response_json, result, created_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, datetime('now')
  )
`;

/** Returns a prepared D1 statement for an append-only audit row (run inside env.DB.batch). */
export function buildAuditStatement(db, entry = {}) {
  const id = entry.id || createAuditId();
  return db.prepare(INSERT_AUDIT_SQL).bind(
    id,
    String(entry.ledger_id || ''),
    String(entry.user_id || ''),
    entry.api_key_id || null,
    entry.actor || 'muse_api',
    entry.operation || 'api_write',
    entry.endpoint || null,
    typeof entry.record_ids_json === 'string' ? entry.record_ids_json : JSON.stringify(entry.record_ids || []),
    entry.before_json != null ? JSON.stringify(entry.before_json) : null,
    entry.after_json != null ? JSON.stringify(entry.after_json) : null,
    entry.reason ? String(entry.reason).slice(0, 1000) : null,
    entry.idempotency_key ? String(entry.idempotency_key).slice(0, 200) : null,
    entry.payload_hash || null,
    entry.response_json != null ? JSON.stringify(entry.response_json) : null,
    entry.result || 'applied'
  );
}

/** Immediately inserts a single audit row (for standalone error/conflict logging). */
export async function writeApiAudit(env, entry = {}) {
  if (!env?.DB) return { id: null };
  const id = entry.id || createAuditId();
  const stmt = buildAuditStatement(env.DB, { ...entry, id });
  await stmt.run();
  return { id };
}

/**
 * Idempotency lookup: same key + same payload -> replay original response;
 * same key + different payload -> 409 mismatch.
 * @returns {Promise<{ status: 'none'|'replay'|'mismatch', row?: object }>}
 */
export async function findIdempotentAudit(env, ledgerId, operation, idempotencyKey, payloadHash) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!env?.DB || !ledgerId || !operation || !cleanKey) return { status: 'none' };

  let rows = [];
  try {
    const res = await env.DB.prepare(
      'SELECT * FROM finance_api_audit WHERE ledger_id = ? AND operation = ? AND idempotency_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 5'
    ).bind(ledgerId, operation, cleanKey).all();
    rows = res?.results || [];
  } catch (e) {
    if (/no such table/i.test(String(e?.message || ''))) return { status: 'none' };
    throw e;
  }

  if (rows.length === 0) return { status: 'none' };

  const primary = rows[0];
  if (payloadHash && primary.payload_hash && primary.payload_hash !== payloadHash) {
    return { status: 'mismatch', row: primary };
  }

  const finalRow = rows.find(r => r.result === 'applied' || r.result === 'no_changes');
  if (finalRow) return { status: 'replay', row: finalRow };
  if (primary.result === 'applied') return { status: 'replay', row: primary };
  return { status: 'none', row: primary };
}
