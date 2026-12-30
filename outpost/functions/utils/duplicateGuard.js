/**
 * duplicateGuard.js - Shared inventory duplicate matcher for the import paths.
 *
 * Matches an incoming Amazon / VineScout source payload against existing inventory rows by:
 *   1. ASIN (auction_items.asin or attributes.asin), case-insensitive
 *   2. Amazon order ID (auction_items.order_id, attributes.order_id, notes marker)
 *   3. Normalized title + source (both sides normalized before comparison)
 *
 * Read-only. Never creates, updates, or deletes auction_items rows.
 */
import { writeSyncAudit } from './syncAudit.js';

/** Statuses that must block new item creation for a duplicate match. */
export const DUPLICATE_BLOCKING_STATUSES = Object.freeze(['Sold', 'Listed']);

const SOURCE_ALIASES = Object.freeze({
  amazon: 'amazon_vinescout',
  amazon_vine: 'amazon_vinescout',
  amazon_vinescout: 'amazon_vinescout',
  vine: 'amazon_vinescout',
  vinescout: 'amazon_vinescout',
  vine_scout: 'amazon_vinescout',
  vscout: 'amazon_vinescout',
  amazon_url: 'amazon_url',
  amazon_url_import: 'amazon_url',
  url_import: 'amazon_url'
});

const MATCH_COLUMNS = `i.id, i.sku, i.item_name, i.status, i.invoice_id, i.attributes, i.notes,
       i.addon_cost, i.est_shipping_cost, i.asin, i.order_id, i.ebay_listing_id,
       i.source_vendor, i.created_at`;

/** Token-normalizes a title: lowercase alphanumeric tokens, single spaces, 1-char noise dropped. */
export function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(t => t.length > 1)
    .join(' ');
}

/** Normalizes an import source label to its canonical key. */
export function normalizeSourceKey(source) {
  const cleaned = String(source || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (!cleaned) return '';
  return SOURCE_ALIASES[cleaned] || cleaned;
}

/** True when two titles normalize to the same key or near-identical token coverage. */
export function titlesMatch(a, b) {
  const ka = normalizeTitleKey(a);
  const kb = normalizeTitleKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const ta = new Set(ka.split(' '));
  const tb = new Set(kb.split(' '));
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size === 0) return false;
  let overlap = 0;
  for (const token of small) {
    if (large.has(token)) overlap += 1;
  }
  if (overlap / small.size < 0.9) return false;
  const lengthRatio = Math.min(ka.length, kb.length) / Math.max(ka.length, kb.length);
  return lengthRatio >= 0.7;
}

/** True when a duplicate match on this status must block creation of a new item. */
export function isDuplicateBlockingStatus(status) {
  return DUPLICATE_BLOCKING_STATUSES.includes(String(status || '').trim());
}

/** Extracts the stored source key for a row (attributes.source preferred, then source_vendor). */
export function rowSourceKey(row) {
  let attrsSource = '';
  if (row?.attributes) {
    try {
      const parsed = typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes;
      attrsSource = parsed?.source || '';
    } catch (_) {
      attrsSource = '';
    }
  }
  return normalizeSourceKey(attrsSource || row?.source_vendor || '');
}

async function safeQuery(db, sql, binds) {
  try {
    const res = await db.prepare(sql).bind(...binds).all();
    return res?.results || [];
  } catch (e) {
    // Early test DBs or pre-migration databases: treat missing column/table as no match.
    if (/no such column|no such table/i.test(String(e?.message || ''))) return [];
    throw e;
  }
}

/**
 * Finds the first existing inventory row that matches the incoming source payload.
 *
 * @returns {Promise<{match: object|null, matched_by: string|null, matched_value: string|null}>}
 */
export async function findDuplicateInventoryMatch(db, userId, input = {}) {
  const none = { match: null, matched_by: null, matched_value: null };
  if (!db || !userId) return none;

  const asin = String(input.asin || '').trim().toUpperCase();
  const orderId = String(input.orderId ?? input.order_id ?? '').trim();
  const title = String(input.title || '').trim();
  const source = normalizeSourceKey(input.source || 'amazon_vinescout');
  const excludeItemId = String(input.excludeItemId || '').trim();

  if (asin) {
    const rows = await safeQuery(db, `
      SELECT ${MATCH_COLUMNS}
      FROM auction_items i
      WHERE i.user_id = ?
        AND i.id != ?
        AND (
          UPPER(TRIM(COALESCE(i.asin, ''))) = ?
          OR UPPER(TRIM(COALESCE(json_extract(i.attributes, '$.asin'), ''))) = ?
        )
      ORDER BY i.created_at ASC
      LIMIT 5
    `, [userId, excludeItemId, asin, asin]);
    if (rows.length > 0) return { match: rows[0], matched_by: 'asin', matched_value: asin };
  }

  if (orderId) {
    const rows = await safeQuery(db, `
      SELECT ${MATCH_COLUMNS}
      FROM auction_items i
      WHERE i.user_id = ?
        AND i.id != ?
        AND (
          TRIM(COALESCE(i.order_id, '')) = ?
          OR TRIM(COALESCE(json_extract(i.attributes, '$.order_id'), '')) = ?
          OR COALESCE(i.notes, '') LIKE ?
        )
      ORDER BY i.created_at ASC
      LIMIT 5
    `, [userId, excludeItemId, orderId, orderId, `%Order ID: ${orderId}%`]);
    if (rows.length > 0) return { match: rows[0], matched_by: 'order_id', matched_value: orderId };
  }

  if (title) {
    const tokens = normalizeTitleKey(title).split(' ').filter(Boolean);
    const anchor = tokens.slice().sort((a, b) => b.length - a.length)[0] || '';
    if (anchor.length >= 4) {
      const rows = await safeQuery(db, `
        SELECT ${MATCH_COLUMNS}
        FROM auction_items i
        WHERE i.user_id = ?
          AND i.id != ?
          AND LOWER(COALESCE(i.item_name, '')) LIKE ?
        ORDER BY i.created_at ASC
        LIMIT 50
      `, [userId, excludeItemId, `%${anchor}%`]);
      for (const row of rows) {
        const rowSource = rowSourceKey(row);
        if (source && rowSource && rowSource !== source) continue;
        if (!titlesMatch(row.item_name, title)) continue;
        return { match: row, matched_by: 'title_source', matched_value: normalizeTitleKey(title) };
      }
    }
  }

  return none;
}

/**
 * Appends a `duplicate_blocked` audit row naming both the existing and the attempted SKU.
 * Local-only (zero eBay writes).
 */
export async function auditDuplicateBlocked(env, entry = {}) {
  const existing = entry.existing || null;
  const attempted = entry.attempted || null;
  return writeSyncAudit(env, {
    phase: 'single',
    user_id: entry.userId,
    item_id: existing?.id || null,
    sku_snapshot: existing?.sku || null,
    title_snapshot: existing?.item_name || attempted?.title || null,
    actor: entry.actor || 'system_job',
    operation: 'duplicate_blocked',
    direction: 'local_only',
    route: entry.route || null,
    result: 'conflict',
    changes: [{
      action: 'duplicate_blocked',
      matched_by: entry.matched_by || null,
      matched_value: entry.matched_value || null,
      source: entry.source || null,
      existing_item_id: existing?.id || null,
      existing_sku: existing?.sku || null,
      existing_status: existing?.status || null,
      existing_title: existing?.item_name || null,
      attempted_sku: attempted?.sku || null,
      attempted_title: attempted?.title || null,
      incoming_asin: attempted?.asin || null,
      incoming_order_id: attempted?.order_id || null
    }],
    notes: `duplicate_blocked: existing ${existing?.sku || 'unknown'} (${existing?.status || 'unknown'}) vs attempted ${attempted?.sku || 'unsaved'}`
  });
}
