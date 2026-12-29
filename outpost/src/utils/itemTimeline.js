/**
 * itemTimeline.js - Single source of truth for the unified per-item chronological timeline (4d).
 * Merges:
 *   - Activity (local edits, offers, sales, channel updates, photo checks, attention events)
 *   - Sync Audit (eBay push/pull/publish/reconcile/baseline/migrate/relist/undo operations)
 *   - Price/Comp (item_comp_snapshots, market comp logs/updates, reprice applies, price edits)
 *
 * Pure ESM (zero React/DOM/Node imports): shared between Workers and React UI.
 */

import { SYNC_OPERATIONS, OPERATION_LABELS } from '../../functions/utils/syncModel.js';
import { groupAuditOperations } from './auditDisplay.js';
import { toIsoUtc, parseUtcDate } from './dateFormat.js';

export const TIMELINE_SOURCES = Object.freeze({
  ALL: 'all',
  ACTIVITY: 'activity',
  SYNC_AUDIT: 'sync_audit',
  PRICE_COMP: 'price_comp'
});

export const TIMELINE_SOURCE_LABELS = Object.freeze({
  activity: 'Activity',
  sync_audit: 'Sync Audit',
  price_comp: 'Price/Comp'
});

export const VALID_TIMELINE_SOURCES = new Set([
  TIMELINE_SOURCES.ACTIVITY,
  TIMELINE_SOURCES.SYNC_AUDIT,
  TIMELINE_SOURCES.PRICE_COMP
]);

export const PRICE_CHANGE_FIELDS = new Set([
  'current_list_price',
  'buy_it_now_price',
  'original_list_price',
  'floor_price',
  'min_sell_price',
  'suggested_list_price',
  'actual_sell_price',
  'target_margin_pct',
  'target_net'
]);

export const SYNC_AUDIT_OPERATIONS = new Set([
  SYNC_OPERATIONS.PULL_FROM_EBAY,
  SYNC_OPERATIONS.PUSH_TO_EBAY,
  SYNC_OPERATIONS.PUBLISH_TO_EBAY,
  SYNC_OPERATIONS.RECONCILE,
  SYNC_OPERATIONS.BASELINE_ESTABLISHED,
  SYNC_OPERATIONS.RECONCILE_DISMISSED,
  SYNC_OPERATIONS.PULL_EBAY_FEES,
  SYNC_OPERATIONS.PULL_EBAY_OPERATIONS,
  SYNC_OPERATIONS.RECONCILE_RETURN_LOCAL,
  SYNC_OPERATIONS.PULL_EBAY_ANALYTICS,
  SYNC_OPERATIONS.PULL_EBAY_LISTINGS_CACHE,
  SYNC_OPERATIONS.PULL_ITEM_IMAGE,
  SYNC_OPERATIONS.MIGRATE_LISTING,
  SYNC_OPERATIONS.RELIST_ON_EBAY,
  SYNC_OPERATIONS.SYNC_ALL,
  SYNC_OPERATIONS.UNDO
]);

export const PRICE_COMP_OPERATIONS = new Set([
  SYNC_OPERATIONS.PULL_EBAY_COMPS,
  SYNC_OPERATIONS.COMP_LOGGED,
  SYNC_OPERATIONS.COMP_UPDATED,
  SYNC_OPERATIONS.REPRICE_APPLY
]);

const SNAPSHOT_AUDIT_DEDUPE_WINDOW_MS = 10 * 1000;

/**
 * Normalizes a requested source filter parameter.
 * @param {string} raw
 * @returns {'activity'|'sync_audit'|'price_comp'|''}
 */
export function normalizeTimelineSourceFilter(raw) {
  const val = String(raw || '').trim().toLowerCase();
  return VALID_TIMELINE_SOURCES.has(val) ? val : '';
}

/**
 * Classifies a grouped sync_audit operation into one of the three canonical timeline sources.
 * @param {object} record
 * @returns {'activity'|'sync_audit'|'price_comp'}
 */
export function classifyAuditTimelineSource(record) {
  const op = String(record?.operation || '').trim().toLowerCase();
  if (PRICE_COMP_OPERATIONS.has(op)) return TIMELINE_SOURCES.PRICE_COMP;
  if (SYNC_AUDIT_OPERATIONS.has(op)) return TIMELINE_SOURCES.SYNC_AUDIT;
  if (
    (op === SYNC_OPERATIONS.LOCAL_EDIT || op === SYNC_OPERATIONS.BULK_UPDATE) &&
    Array.isArray(record?.changes) &&
    record.changes.some(ch => PRICE_CHANGE_FIELDS.has(String(ch?.field || '').trim()))
  ) {
    return TIMELINE_SOURCES.PRICE_COMP;
  }
  return TIMELINE_SOURCES.ACTIVITY;
}

/**
 * Converts an item_comp_snapshots row into a unified timeline entry.
 * @param {object} snapshot
 * @returns {object|null}
 */
export function buildCompSnapshotTimelineEntry(snapshot) {
  if (!snapshot || !snapshot.id) return null;
  const rawTs = snapshot.fetched_at || snapshot.created_at || null;
  const displayAt = toIsoUtc(rawTs) || rawTs;
  const status = String(snapshot.status || 'success').trim().toLowerCase();
  const title = status === 'failed'
    ? 'Market comp refresh failed'
    : (status === 'empty' ? 'Market comp snapshot (0 valid comps)' : 'Market comp snapshot');
  return {
    id: `comp_snap_${snapshot.id}`,
    entry_type: 'comp_snapshot',
    source: TIMELINE_SOURCES.PRICE_COMP,
    source_label: TIMELINE_SOURCE_LABELS.price_comp,
    timestamp: displayAt,
    display_at: displayAt,
    actor: snapshot.actor || 'system_job',
    operation: snapshot.source || 'ebay_browse',
    title,
    status,
    snapshot_id: snapshot.id,
    query_text: snapshot.query_text || '',
    valid_count: Number(snapshot.valid_count || 0),
    entries_count: Number(snapshot.entries_count || 0),
    median_landed: snapshot.median_landed != null ? Number(snapshot.median_landed) : null,
    p25_landed: snapshot.p25_landed != null ? Number(snapshot.p25_landed) : null,
    p75_landed: snapshot.p75_landed != null ? Number(snapshot.p75_landed) : null,
    item_price_at_fetch: snapshot.item_price_at_fetch != null ? Number(snapshot.item_price_at_fetch) : null,
    item_floor_at_fetch: snapshot.item_floor_at_fetch != null ? Number(snapshot.item_floor_at_fetch) : null,
    error_message: snapshot.error_message || null,
    http_status: snapshot.http_status != null ? Number(snapshot.http_status) : null,
    reversible: false
  };
}

/**
 * Merges grouped sync_audit records and item_comp_snapshots into one newest-first timeline.
 * Deduplicates bare pull_ebay_comps audit stubs only when a matching item_comp_snapshots row
 * sits within 10 seconds so richer Price/Comp snapshot details appear once without data loss.
 *
 * @param {{ auditRecords?: Array<object>, compSnapshots?: Array<object>, source?: string, nowMs?: number }} params
 * @returns {{ entries: Array<object>, source_counts: { all: number, activity: number, sync_audit: number, price_comp: number } }}
 */
export function buildUnifiedItemTimeline({
  auditRecords = [],
  compSnapshots = [],
  source = '',
  nowMs = Date.now()
} = {}) {
  const snapshotEntries = (Array.isArray(compSnapshots) ? compSnapshots : [])
    .map(buildCompSnapshotTimelineEntry)
    .filter(Boolean);

  const snapshotTimesMs = snapshotEntries.map(s => ({
    ms: s.display_at ? (parseUtcDate(s.display_at)?.getTime() || 0) : 0,
    actor: s.actor
  }));

  const groupedAudit = groupAuditOperations(auditRecords, nowMs);
  const auditEntries = [];

  for (const op of groupedAudit) {
    const hasNoChanges = !Array.isArray(op.changes) || op.changes.length === 0;
    if (op.operation === SYNC_OPERATIONS.PULL_EBAY_COMPS && hasNoChanges && snapshotTimesMs.length > 0) {
      const opMs = op.display_at ? (parseUtcDate(op.display_at)?.getTime() || 0) : 0;
      const matchedSnapshot = snapshotTimesMs.some(s =>
        s.ms > 0 && opMs > 0 && Math.abs(s.ms - opMs) <= SNAPSHOT_AUDIT_DEDUPE_WINDOW_MS
      );
      if (matchedSnapshot) continue;
    }

    const classifiedSource = classifyAuditTimelineSource(op);
    auditEntries.push({
      ...op,
      id: `audit_${op.operation_id}`,
      entry_type: 'audit',
      source: classifiedSource,
      source_label: TIMELINE_SOURCE_LABELS[classifiedSource] || TIMELINE_SOURCE_LABELS.activity,
      timestamp: op.display_at,
      title: OPERATION_LABELS[op.operation] || op.operation
    });
  }

  const merged = [...auditEntries, ...snapshotEntries];
  merged.sort((a, b) => {
    const ta = a.display_at ? (parseUtcDate(a.display_at)?.getTime() || 0) : 0;
    const tb = b.display_at ? (parseUtcDate(b.display_at)?.getTime() || 0) : 0;
    if (tb !== ta) return tb - ta;
    return String(a.id).localeCompare(String(b.id));
  });

  const sourceCounts = {
    all: merged.length,
    activity: 0,
    sync_audit: 0,
    price_comp: 0
  };
  for (const entry of merged) {
    if (entry.source === TIMELINE_SOURCES.PRICE_COMP) sourceCounts.price_comp += 1;
    else if (entry.source === TIMELINE_SOURCES.SYNC_AUDIT) sourceCounts.sync_audit += 1;
    else sourceCounts.activity += 1;
  }

  const activeFilter = normalizeTimelineSourceFilter(source);
  const filtered = activeFilter
    ? merged.filter(entry => entry.source === activeFilter)
    : merged;

  return {
    entries: filtered,
    source_counts: sourceCounts
  };
}
