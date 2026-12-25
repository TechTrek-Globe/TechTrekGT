import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  History, RotateCcw, Loader2, AlertTriangle, CheckCircle2, Filter, Lock,
  ChevronDown, ChevronRight
} from 'lucide-react';
import { getItemAuditHistory, previewSyncUndo, applySyncUndo } from '../../utils/auctionApi';
import { OPERATION_LABELS, DIRECTION_LABELS, ACTOR_LABELS } from '../../../functions/utils/syncModel.js';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { groupAuditOperations } from '../../utils/auditDisplay';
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
  no_changes: 'bg-slate-700/70 text-slate-100 border-slate-500',
  conflict: 'bg-amber-500/15 text-amber-200 border-amber-500/35',
  failed: 'bg-red-500/15 text-red-200 border-red-500/35',
  partial: 'bg-orange-500/15 text-orange-200 border-orange-500/35',
  pending: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  stuck: 'bg-rose-500/20 text-rose-200 border-rose-500/50'
};

/**
 * EditTabHistory - Append-only per-item audit history tab with collapsed intent/outcome rows,
 * stuck-operation detection (>60s), Eastern timezone labels, WCAG AA metadata contrast,
 * and guarded undo. Readable at 375px width.
 */
export function EditTabHistory({ item, onAfterUndo }) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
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
        limit: 100
      });
      setRecords(Array.isArray(res.records) ? res.records : []);
    } catch (e) {
      setError(e?.message || 'Failed to load item history.');
    } finally {
      setLoading(false);
    }
  }, [item?.id, actorFilter, directionFilter]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const operations = useMemo(() => groupAuditOperations(records), [records]);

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
    <div className="space-y-3 text-xs">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-slate-950/60 border border-slate-800 rounded-xl p-3">
        <div className="flex items-center gap-2 text-white font-bold">
          <History className="w-4 h-4 text-amber-400" />
          <span>Immutable Audit History ({operations.length})</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Filter className="w-3.5 h-3.5 text-slate-300 hidden sm:block" />
          <select
            value={actorFilter}
            onChange={(e) => setActorFilter(e.target.value)}
            aria-label="Filter by actor"
            className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
          >
            <option value="">All actors</option>
            <option value="jon_ui">Jon (UI)</option>
            <option value="muse_api">Muse API</option>
            <option value="system_job">System Job</option>
            <option value="ebay_webhook">eBay Webhook</option>
          </select>
          <select
            value={directionFilter}
            onChange={(e) => setDirectionFilter(e.target.value)}
            aria-label="Filter by direction"
            className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
          >
            <option value="">All directions</option>
            <option value="ebay_to_outpost">eBay -&gt; Outpost</option>
            <option value="outpost_to_ebay">Outpost -&gt; eBay</option>
            <option value="read_only">Read-only compare</option>
            <option value="local_only">Outpost only</option>
          </select>
        </div>
      </div>

      {undoSuccess && (
        <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span>{undoSuccess}</span>
        </div>
      )}

      {error && (
        <div className="p-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {undoConflict && (
        <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 space-y-1.5">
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
        <div className="py-8 flex items-center justify-center gap-2 text-slate-200">
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          <span>Loading history...</span>
        </div>
      ) : operations.length === 0 ? (
        <div className="p-6 text-center rounded-xl bg-slate-950/40 border border-slate-800 text-slate-200">
          No audit records yet for this item.
        </div>
      ) : (
        <div className="space-y-2.5">
          {operations.map(rec => {
            const isExpanded = Boolean(expandedOps[rec.operation_id]);
            const canUndo = rec.reversible && !rec.needs_attention && rec.display_result === 'applied' && !rec.already_undone;
            const badgeLabel = rec.needs_attention
              ? 'Needs attention: stuck operation'
              : (rec.operation === 'pull_ebay_comps' && rec.display_result !== 'failed' && rec.display_result !== 'conflict'
                ? 'Comps fetched (preview)'
                : rec.display_result);
            return (
              <div
                key={rec.operation_id}
                className={`p-3 rounded-xl bg-slate-950/75 border space-y-2 ${
                  rec.needs_attention ? 'border-rose-500/50' : 'border-slate-800'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(rec.operation_id)}
                      aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? 'Collapse' : 'Expand'} details for ${rec.operation_id}`}
                      className="mt-0.5 p-0.5 rounded text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex-shrink-0"
                    >
                      {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    </button>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold text-white">
                          {OPERATION_LABELS[rec.operation] || rec.operation}
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-100 border border-slate-600">
                          {DIRECTION_LABELS[rec.direction] || rec.direction}
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/30">
                          {ACTOR_LABELS[rec.actor] || rec.actor}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${RESULT_BADGE[rec.display_result] || RESULT_BADGE.no_changes}`}>
                          {badgeLabel}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-300 font-mono flex flex-wrap gap-x-2 gap-y-0.5">
                        <span className="break-all">op: {rec.operation_id}</span>
                        {rec.undo_of && <span className="break-all">(undo of {rec.undo_of})</span>}
                        {rec.ebay_listing_id && <span className="whitespace-nowrap">listing #{rec.ebay_listing_id}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-300 font-mono sm:text-right flex-shrink-0 pl-6 sm:pl-0">
                    {formatEasternDateTime(rec.display_at)}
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
                  <div className="space-y-2 pt-2 border-t border-slate-800/80 pl-1 sm:pl-6">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                      <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                        <span className="text-slate-300 font-semibold block">Intent time</span>
                        <span className="font-mono text-white">
                          {rec.intent_at ? formatEasternDateTime(rec.intent_at) : 'Single-phase write (no separate intent)'}
                        </span>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                        <span className="text-slate-300 font-semibold block">Outcome time</span>
                        <span className="font-mono text-white">
                          {rec.outcome_at ? formatEasternDateTime(rec.outcome_at) : 'Pending / missing outcome'}
                        </span>
                      </div>
                    </div>

                    {rec.changes && rec.changes.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-300">Per-field changes</div>
                        {rec.changes.map((ch, idx) => (
                          <div key={idx} className="p-2 rounded-lg bg-slate-900 border border-slate-800 font-mono text-[11px] break-words">
                            <span className="text-amber-300 font-semibold">{ch.field}</span>:{' '}
                            <ExpandableText text={formatShort(ch.before)} limit={120} className="text-slate-300" />
                            {' -> '}
                            <ExpandableText text={formatShort(ch.after)} limit={120} className="text-emerald-300" />
                          </div>
                        ))}
                      </div>
                    )}

                    {rec.ebay_error && (
                      <div className="p-2 rounded-lg bg-red-950/50 border border-red-500/30 text-red-100 text-[11px] font-mono break-words">
                        eBay error {rec.ebay_error.error_id || ''} (HTTP {rec.ebay_error.http_status || '?'}): {rec.ebay_error.message}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-800/70">
                  {rec.already_undone ? (
                    <span className="text-[11px] text-slate-300">Undone by {rec.undone_by}</span>
                  ) : !rec.reversible ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-slate-300">
                      <Lock className="w-3 h-3" /> {rec.irreversible_reason || 'Irreversible'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-emerald-300">Reversible</span>
                  )}

                  {canUndo && (
                    <button
                      type="button"
                      disabled={undoBusy}
                      onClick={() => startUndo(rec.operation_id)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" /> Undo
                    </button>
                  )}
                </div>
              </div>
            );
          })}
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
