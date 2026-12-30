import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  History, RotateCcw, Loader2, AlertTriangle, CheckCircle2, Filter, Lock,
  ChevronDown, ChevronRight, TrendingUp
} from 'lucide-react';
import { getItemAuditHistory, previewSyncUndo, applySyncUndo } from '../../utils/auctionApi';
import { OPERATION_LABELS, DIRECTION_LABELS, ACTOR_LABELS } from '../../../functions/utils/syncModel.js';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { fmtCurrency } from '../../utils/formulaPreview';
import {
  TIMELINE_SOURCES,
  TIMELINE_SOURCE_LABELS,
  TIMELINE_EVENT_TYPES,
  TIMELINE_EVENT_TYPE_LABELS,
  classifyTimelineEventType,
  isTimelineEntryUndoable,
  formatHistoricalVsCurrentBasis,
  buildUnifiedItemTimeline
} from '../../utils/itemTimeline';
import { ConfirmModal } from '../ui/ConfirmModal';
import { ExpandableText } from '../sync/DiffFieldView';

function formatShort(val) {
  if (val === null || val === undefined || val === '') return '(empty)';
  if (typeof val === 'object') {
    try { return JSON.stringify(val); } catch (_) { return String(val); }
  }
  return String(val);
}

const RESULT_BADGE = {
  applied: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
  success: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
  empty: 'bg-slate-700/70 text-slate-200 border-slate-500',
  no_changes: 'bg-slate-700/70 text-slate-100 border-slate-500',
  conflict: 'bg-amber-500/15 text-amber-200 border-amber-500/35',
  failed: 'bg-red-500/15 text-red-200 border-red-500/35',
  partial: 'bg-orange-500/15 text-orange-200 border-orange-500/35',
  pending: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  stuck: 'bg-rose-500/20 text-rose-200 border-rose-500/50'
};

const SOURCE_BADGE = {
  activity: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  sync_audit: 'bg-blue-500/15 text-blue-200 border-blue-500/35',
  price_comp: 'bg-purple-500/15 text-purple-200 border-purple-500/35'
};

const SOURCE_FILTER_OPTIONS = [
  { id: '', label: 'All', countKey: 'all' },
  { id: TIMELINE_SOURCES.ACTIVITY, label: TIMELINE_SOURCE_LABELS.activity, countKey: 'activity' },
  { id: TIMELINE_SOURCES.SYNC_AUDIT, label: TIMELINE_SOURCE_LABELS.sync_audit, countKey: 'sync_audit' },
  { id: TIMELINE_SOURCES.PRICE_COMP, label: TIMELINE_SOURCE_LABELS.price_comp, countKey: 'price_comp' }
];

const EVENT_TYPE_OPTIONS = [
  { id: '', label: 'All event types' },
  { id: TIMELINE_EVENT_TYPES.PRICE_COMP, label: TIMELINE_EVENT_TYPE_LABELS.price_comp },
  { id: TIMELINE_EVENT_TYPES.SYNC, label: TIMELINE_EVENT_TYPE_LABELS.sync },
  { id: TIMELINE_EVENT_TYPES.LOCAL_EDIT, label: TIMELINE_EVENT_TYPE_LABELS.local_edit },
  { id: TIMELINE_EVENT_TYPES.RECONCILE_SALE, label: TIMELINE_EVENT_TYPE_LABELS.reconcile_sale },
  { id: TIMELINE_EVENT_TYPES.CHECKS, label: TIMELINE_EVENT_TYPE_LABELS.checks }
];

const PAGE_SIZE = 15;

/**
 * EditTabHistory - Single owner surface for the unified per-item chronological timeline (4d + T2).
 * Merges Activity, Sync Audit (with event-type filter, scoped Undo, and stuck detection),
 * and Price/Comp history with explicit Historical vs Current basis labels.
 */
export function EditTabHistory({
  item,
  onAfterUndo,
  initialEntries = null,
  initialSourceCounts = null,
  currentPricing = null
}) {
  const [records, setRecords] = useState([]);
  const [compSnapshots, setCompSnapshots] = useState([]);
  const [serverTimeline, setServerTimeline] = useState(initialEntries);
  const [serverSourceCounts, setServerSourceCounts] = useState(initialSourceCounts);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [hideRoutineChecks, setHideRoutineChecks] = useState(true);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [actorFilter, setActorFilter] = useState('');
  const [directionFilter, setDirectionFilter] = useState('');
  const [expandedOps, setExpandedOps] = useState({});
  const [undoPreview, setUndoPreview] = useState(null);
  const [undoConflict, setUndoConflict] = useState(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoSuccess, setUndoSuccess] = useState('');

  const loadHistory = useCallback(async () => {
    if (!item?.id) return;
    setLoading(true);
    setError('');
    try {
      const res = await getItemAuditHistory(item.id, {
        actor: actorFilter,
        direction: directionFilter,
        source: sourceFilter,
        limit: 100
      });
      setRecords(Array.isArray(res.records) ? res.records : []);
      setCompSnapshots(Array.isArray(res.comp_snapshots) ? res.comp_snapshots : []);
      setServerTimeline(Array.isArray(res.timeline) ? res.timeline : null);
      setServerSourceCounts(res.source_counts && typeof res.source_counts === 'object' ? res.source_counts : null);
    } catch (e) {
      setError(e?.message || 'Failed to load item timeline.');
    } finally {
      setLoading(false);
    }
  }, [item?.id, actorFilter, directionFilter, sourceFilter]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const fallbackTimeline = useMemo(
    () => buildUnifiedItemTimeline({
      auditRecords: records,
      compSnapshots,
      source: sourceFilter
    }),
    [records, compSnapshots, sourceFilter]
  );

  const rawTimelineEntries = serverTimeline !== null ? serverTimeline : fallbackTimeline.entries;
  const sourceCounts = serverSourceCounts || fallbackTimeline.source_counts;

  const routineCheckCount = useMemo(
    () => rawTimelineEntries.filter(e => classifyTimelineEventType(e) === TIMELINE_EVENT_TYPES.CHECKS).length,
    [rawTimelineEntries]
  );

  const filteredEntries = useMemo(() => {
    return rawTimelineEntries.filter(entry => {
      const eventType = classifyTimelineEventType(entry);
      if (eventTypeFilter && eventType !== eventTypeFilter) return false;
      if (hideRoutineChecks && !eventTypeFilter && eventType === TIMELINE_EVENT_TYPES.CHECKS) return false;
      return true;
    });
  }, [rawTimelineEntries, eventTypeFilter, hideRoutineChecks]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleLimit),
    [filteredEntries, visibleLimit]
  );
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);

  const livePrice = currentPricing?.listPrice ?? item?.current_list_price ?? null;
  const liveFloor = currentPricing?.breakEvenFloor ?? item?.min_sell_price ?? null;

  const toggleExpand = (opId) => {
    setExpandedOps(prev => ({ ...prev, [opId]: !prev[opId] }));
  };

  const startUndo = async (operationId) => {
    setUndoBusy(true);
    setError('');
    setUndoSuccess('');
    setUndoConflict(null);
    try {
      const res = await previewSyncUndo(operationId);
      setUndoPreview(res);
    } catch (e) {
      if (e?.status === 409 && Array.isArray(e?.conflicts) && e.conflicts.length > 0) {
        setUndoConflict({ message: e.message, conflicts: e.conflicts });
      } else {
        setError(e?.message || 'Unable to preview undo.');
      }
    } finally {
      setUndoBusy(false);
    }
  };

  const confirmUndo = async () => {
    if (!undoPreview?.undo_of || !undoPreview?.preview_token) return;
    setUndoBusy(true);
    setError('');
    try {
      const res = await applySyncUndo(undoPreview.undo_of, undoPreview.preview_token);
      setUndoSuccess(res?.message || `Undo applied (operation ${res?.operation_id || ''}).`);
      setUndoPreview(null);
      await loadHistory();
      onAfterUndo?.(res);
    } catch (e) {
      setError(e?.message || 'Undo failed.');
      setUndoPreview(null);
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <div className="space-y-2.5 text-xs" data-testid="item-timeline-owner">
      <div className="flex flex-col gap-2 bg-slate-950/60 border border-slate-800 rounded-xl p-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="flex items-center gap-2 text-white font-bold min-w-0">
            <History className="w-4 h-4 text-amber-400 shrink-0" />
            <span>Item Timeline ({filteredEntries.length})</span>
            {hideRoutineChecks && !eventTypeFilter && routineCheckCount > 0 && (
              <span className="text-[10.5px] font-normal text-slate-400">
                ({routineCheckCount} routine hidden)
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-400 hidden sm:block" />
            <select
              value={eventTypeFilter}
              onChange={(e) => { setEventTypeFilter(e.target.value); setVisibleLimit(PAGE_SIZE); }}
              aria-label="Filter by event type"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-100"
            >
              {EVENT_TYPE_OPTIONS.map(opt => (
                <option key={opt.id || 'all'} value={opt.id}>{opt.label}</option>
              ))}
            </select>
            <select
              value={actorFilter}
              onChange={(e) => { setActorFilter(e.target.value); setVisibleLimit(PAGE_SIZE); }}
              aria-label="Filter by actor"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-100"
            >
              <option value="">All actors</option>
              <option value="jon_ui">Jon (UI)</option>
              <option value="muse_api">Muse API</option>
              <option value="system_job">System Job</option>
              <option value="ebay_webhook">eBay Webhook</option>
            </select>
            <select
              value={directionFilter}
              onChange={(e) => { setDirectionFilter(e.target.value); setVisibleLimit(PAGE_SIZE); }}
              aria-label="Filter by direction"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-100"
            >
              <option value="">All directions</option>
              <option value="ebay_to_outpost">eBay -&gt; Outpost</option>
              <option value="outpost_to_ebay">Outpost -&gt; eBay</option>
              <option value="read_only">Read-only compare</option>
              <option value="local_only">Outpost only</option>
            </select>
          </div>
        </div>

        {/* Source filter pills + routine check toggle */}
        <div
          className="flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-slate-800/80"
          data-testid="timeline-source-filters"
          role="group"
          aria-label="Filter timeline by source"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {SOURCE_FILTER_OPTIONS.map(opt => {
              const active = sourceFilter === opt.id;
              const count = Number(sourceCounts?.[opt.countKey] ?? 0);
              return (
                <button
                  key={opt.countKey}
                  type="button"
                  aria-pressed={active}
                  onClick={() => { setSourceFilter(opt.id); setVisibleLimit(PAGE_SIZE); }}
                  className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold border transition-colors cursor-pointer ${
                    active
                      ? 'bg-amber-500/20 text-amber-200 border-amber-400/60'
                      : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500 hover:text-white'
                  }`}
                >
                  {opt.label} ({count})
                </button>
              );
            })}
          </div>

          {routineCheckCount > 0 && !eventTypeFilter && (
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={hideRoutineChecks}
                onChange={(e) => setHideRoutineChecks(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 text-amber-500"
              />
              <span>Hide routine checks ({routineCheckCount})</span>
            </label>
          )}
        </div>
      </div>

      {undoSuccess && (
        <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span>{undoSuccess}</span>
        </div>
      )}

      {error && (
        <div className="p-2 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {undoConflict && (
        <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 space-y-1.5">
          <div className="font-bold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 text-amber-400" /> Undo Conflict (Newer Edit Preserved)
          </div>
          <p className="text-[11px]">{undoConflict.message}</p>
          {undoConflict.conflicts.map((c, idx) => (
            <div key={idx} className="text-[11px] font-mono bg-slate-950/70 p-2 rounded border border-amber-500/20 break-words">
              {c.field}: current={formatShort(c.current_value)} vs expected={formatShort(c.expected_after)} (undo target={formatShort(c.original_before)})
            </div>
          ))}
        </div>
      )}

      {loading ? (
        <div className="py-6 flex items-center justify-center gap-2 text-slate-200">
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          <span>Loading timeline...</span>
        </div>
      ) : visibleEntries.length === 0 ? (
        <div className="p-5 text-center rounded-xl bg-slate-950/40 border border-slate-800 text-slate-300">
          No timeline entries match this filter.
        </div>
      ) : (
        <div className="space-y-2">
          {visibleEntries.map(entry => {
            const sourceKey = entry.source || TIMELINE_SOURCES.ACTIVITY;
            const sourceLabel = entry.source_label || TIMELINE_SOURCE_LABELS[sourceKey] || 'Activity';
            const sourceCls = SOURCE_BADGE[sourceKey] || SOURCE_BADGE.activity;

            if (entry.entry_type === 'comp_snapshot') {
              const basis = formatHistoricalVsCurrentBasis({
                historicalPrice: entry.item_price_at_fetch,
                historicalFloor: entry.item_floor_at_fetch,
                currentPrice: livePrice,
                currentFloor: liveFloor
              });
              return (
                <div
                  key={entry.id}
                  data-testid="timeline-entry-row"
                  data-timeline-source={sourceKey}
                  className="p-2.5 rounded-xl bg-slate-950/75 border border-purple-500/25 space-y-1.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <TrendingUp className="w-3.5 h-3.5 text-purple-300 flex-shrink-0" />
                      <span
                        data-testid={`timeline-source-badge-${sourceKey}`}
                        className={`px-1.5 py-0 rounded text-[9.5px] font-bold border ${sourceCls}`}
                      >
                        {sourceLabel}
                      </span>
                      <span className="font-bold text-white">{entry.title}</span>
                      <span className="px-1.5 py-0 rounded text-[9.5px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/30">
                        {ACTOR_LABELS[entry.actor] || entry.actor}
                      </span>
                      <span className={`px-1.5 py-0 rounded text-[9.5px] font-bold border ${RESULT_BADGE[entry.status] || RESULT_BADGE.no_changes}`}>
                        {entry.status}
                      </span>
                    </div>
                    <div className="text-[10.5px] text-slate-300 font-mono sm:text-right flex-shrink-0">
                      {formatEasternDateTime(entry.display_at)}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-[10.5px]">
                    <div className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block text-[9.5px]">Historical Median</span>
                      <span className="font-mono font-bold text-purple-200">
                        {entry.median_landed != null ? fmtCurrency(entry.median_landed) : '--'}
                      </span>
                    </div>
                    <div className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block text-[9.5px]">Range (p25 / p75)</span>
                      <span className="font-mono text-slate-200">
                        {entry.p25_landed != null || entry.p75_landed != null
                          ? `${entry.p25_landed != null ? fmtCurrency(entry.p25_landed) : '--'} / ${entry.p75_landed != null ? fmtCurrency(entry.p75_landed) : '--'}`
                          : '--'}
                      </span>
                    </div>
                    <div className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800" data-testid="timeline-historical-basis">
                      <span className="text-slate-400 block text-[9.5px]">Historical Price / Floor</span>
                      <span className="font-mono text-slate-200">
                        {basis.historicalPrice != null ? fmtCurrency(basis.historicalPrice) : '--'}
                        {' / '}
                        {basis.historicalFloor != null ? fmtCurrency(basis.historicalFloor) : '--'}
                      </span>
                      {(basis.priceDiffers || basis.floorDiffers) && (
                        <span className="block text-[9.5px] font-mono text-cyan-300" data-testid="timeline-current-basis">
                          Current: {basis.currentPrice != null ? fmtCurrency(basis.currentPrice) : '--'}
                          {' / '}
                          {basis.currentFloor != null ? fmtCurrency(basis.currentFloor) : '--'}
                        </span>
                      )}
                    </div>
                    <div className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block text-[9.5px]">Valid Comps</span>
                      <span className="font-mono font-bold text-slate-100">
                        {entry.valid_count}/{entry.entries_count}
                      </span>
                    </div>
                  </div>

                  {entry.query_text && (
                    <div className="text-[10.5px] text-slate-400 font-mono truncate">
                      Query: {entry.query_text}
                    </div>
                  )}

                  {entry.error_message && (
                    <div className="p-1.5 rounded-lg bg-red-950/50 border border-red-500/30 text-red-100 text-[10.5px] font-mono break-words">
                      HTTP {entry.http_status || '?'}: {entry.error_message}
                    </div>
                  )}
                </div>
              );
            }

            const rec = entry;
            const isExpanded = Boolean(expandedOps[rec.operation_id]);
            const canUndo = isTimelineEntryUndoable(rec);
            const badgeLabel = rec.needs_attention
              ? 'Needs attention: stuck operation'
              : (rec.operation === 'pull_ebay_comps' && rec.display_result !== 'failed' && rec.display_result !== 'conflict'
                ? 'Comps fetched (preview)'
                : rec.display_result);
            return (
              <div
                key={rec.id || rec.operation_id}
                data-testid="timeline-entry-row"
                data-timeline-source={sourceKey}
                className={`p-2.5 rounded-xl bg-slate-950/75 border space-y-1.5 ${
                  rec.needs_attention ? 'border-rose-500/50' : 'border-slate-800'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
                  <div className="flex items-start gap-1.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(rec.operation_id)}
                      aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? 'Collapse' : 'Expand'} details for ${rec.operation_id}`}
                      className="mt-0.5 p-0.5 rounded text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex-shrink-0"
                    >
                      {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    </button>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          data-testid={`timeline-source-badge-${sourceKey}`}
                          className={`px-1.5 py-0 rounded text-[9.5px] font-bold border ${sourceCls}`}
                        >
                          {sourceLabel}
                        </span>
                        <span className="font-bold text-white">
                          {OPERATION_LABELS[rec.operation] || rec.title || rec.operation}
                        </span>
                        <span className="px-1.5 py-0 rounded text-[9.5px] font-semibold bg-slate-800 text-slate-100 border border-slate-600">
                          {DIRECTION_LABELS[rec.direction] || rec.direction}
                        </span>
                        <span className="px-1.5 py-0 rounded text-[9.5px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/30">
                          {ACTOR_LABELS[rec.actor] || rec.actor}
                        </span>
                        <span className={`px-1.5 py-0 rounded text-[9.5px] font-bold border ${RESULT_BADGE[rec.display_result] || RESULT_BADGE.no_changes}`}>
                          {badgeLabel}
                        </span>
                        {rec.already_undone && (
                          <span className="text-[10px] text-slate-400">Undone</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 sm:justify-end flex-shrink-0 pl-5 sm:pl-0">
                    {canUndo && (
                      <button
                        type="button"
                        data-testid="timeline-undo-btn"
                        disabled={undoBusy}
                        onClick={() => startUndo(rec.operation_id)}
                        className="px-2 py-0.5 rounded-lg text-[10.5px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/35 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" /> Undo
                      </button>
                    )}
                    <span className="text-[10.5px] text-slate-300 font-mono whitespace-nowrap">
                      {formatEasternDateTime(rec.display_at)}
                    </span>
                  </div>
                </div>

                {rec.needs_attention && (
                  <div className="p-2 rounded-lg bg-rose-950/60 border border-rose-500/40 text-rose-100 text-[11px] flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-300 flex-shrink-0 mt-0.5" />
                    <span>
                      Stuck operation ({rec.operation_id}): intent logged {rec.stuck_age_seconds}s ago with no outcome record. Verify live eBay state before retrying.
                    </span>
                  </div>
                )}

                {isExpanded && (
                  <div className="space-y-2 pt-2 border-t border-slate-800/80 pl-1 sm:pl-5">
                    <div className="text-[10.5px] text-slate-400 font-mono flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>op: {rec.operation_id}</span>
                      {rec.undo_of && <span>undo of {rec.undo_of}</span>}
                      {rec.ebay_listing_id && <span>listing #{rec.ebay_listing_id}</span>}
                      {rec.already_undone ? (
                        <span>Undone by {rec.undone_by}</span>
                      ) : !rec.reversible ? (
                        <span className="inline-flex items-center gap-1">
                          <Lock className="w-2.5 h-2.5" /> {rec.irreversible_reason || 'Non-reversible'}
                        </span>
                      ) : (
                        <span className="text-emerald-300">Reversible</span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[10.5px]">
                      <div className="p-1.5 rounded-lg bg-slate-900 border border-slate-800">
                        <span className="text-slate-400 font-semibold block">Intent time</span>
                        <span className="font-mono text-white">
                          {rec.intent_at ? formatEasternDateTime(rec.intent_at) : 'Single-phase write'}
                        </span>
                      </div>
                      <div className="p-1.5 rounded-lg bg-slate-900 border border-slate-800">
                        <span className="text-slate-400 font-semibold block">Outcome time</span>
                        <span className="font-mono text-white">
                          {rec.outcome_at ? formatEasternDateTime(rec.outcome_at) : 'Pending / missing outcome'}
                        </span>
                      </div>
                    </div>

                    {rec.changes && rec.changes.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-300">Per-field changes</div>
                        {rec.changes.map((ch, idx) => (
                          <div key={idx} className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 font-mono text-[10.5px] break-words">
                            <span className="text-amber-300 font-semibold">{ch.field}</span>:{' '}
                            <span className="text-slate-400">Historical </span>
                            <ExpandableText text={formatShort(ch.before)} limit={120} className="text-slate-300" />
                            {' -> '}
                            <ExpandableText text={formatShort(ch.after)} limit={120} className="text-emerald-300" />
                          </div>
                        ))}
                      </div>
                    )}

                    {rec.ebay_error && (
                      <div className="p-1.5 rounded-lg bg-red-950/50 border border-red-500/30 text-red-100 text-[10.5px] font-mono break-words">
                        eBay error {rec.ebay_error.error_id || ''} (HTTP {rec.ebay_error.http_status || '?'}): {rec.ebay_error.message}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {remainingCount > 0 && (
            <button
              type="button"
              data-testid="timeline-show-more-btn"
              onClick={() => setVisibleLimit(prev => prev + PAGE_SIZE)}
              className="w-full py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-amber-300 cursor-pointer transition-colors"
            >
              Show more ({remainingCount} remaining)
            </button>
          )}
        </div>
      )}

      <ConfirmModal
        isOpen={Boolean(undoPreview)}
        title="Confirm Guarded Undo"
        message={undoPreview?.confirm_summary || 'Restore prior values?'}
        confirmLabel="Apply Undo"
        variant="warning"
        zIndexClass="z-[80]"
        loading={undoBusy}
        onConfirm={confirmUndo}
        onCancel={() => setUndoPreview(null)}
      />
    </div>
  );
}
