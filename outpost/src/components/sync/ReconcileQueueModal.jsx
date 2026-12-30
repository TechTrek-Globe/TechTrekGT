import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X, RefreshCw, Loader2, CheckCircle2, AlertTriangle, ArrowDownLeft, ArrowUpRight,
  GitCompare, Eye, Database, EyeOff
} from 'lucide-react';
import {
  runReconcileInventory,
  getLatestReconcileRun,
  updateReconcileItemStatus,
  establishReconcileBaseline,
  dismissReconcileFields,
  previewEbaySync,
  applyEbaySync
} from '../../utils/auctionApi';
import { formatEasternDateTime, formatRelativeAge } from '../../utils/dateFormat';
import { SyncDiffModal } from './SyncDiffModal';
import { ConfirmModal } from '../ui/ConfirmModal';
import { mapReconcileFieldToSection } from '../../utils/listingSections';

const GROUP_META = [
  { key: 'baseline_missing', label: 'Missing Baseline', color: 'text-amber-200 border-amber-500/40 bg-amber-500/15' },
  { key: 'conflict', label: 'Conflicts', color: 'text-rose-200 border-rose-500/40 bg-rose-500/15' },
  { key: 'pull_available', label: 'Pull Available', color: 'text-cyan-200 border-cyan-500/35 bg-cyan-500/10' },
  { key: 'push_available', label: 'Push Available', color: 'text-purple-200 border-purple-500/35 bg-purple-500/10' },
  { key: 'error', label: 'Errors', color: 'text-red-200 border-red-500/35 bg-red-500/10' },
  { key: 'no_changes', label: 'No Changes', color: 'text-emerald-200 border-emerald-500/35 bg-emerald-500/10' }
];

const EMPTY_GROUPS = () => ({
  baseline_missing: [],
  conflict: [],
  pull_available: [],
  push_available: [],
  error: [],
  no_changes: []
});

/**
 * ReconcileQueueModal - Three-way read-only Reconcile review queue with explicit baseline
 * establishment, per-field direction badges, stale-run banner, dismiss, and subset apply.
 * Opening loads GET /api/ebay/reconcile-runs/latest WITHOUT starting a scan.
 */
export function ReconcileQueueModal({ isOpen, onClose, onAnyApplied, initialRunId = null, highlightItemId = null }) {
  const [run, setRun] = useState(null);
  const [activeRunId, setActiveRunId] = useState(initialRunId || null);
  const [supersededBy, setSupersededBy] = useState(null);
  const [listedCounts, setListedCounts] = useState(null);
  const [staleInfo, setStaleInfo] = useState({ stale: false, lastAppliedAt: null, ageSeconds: null });
  const [groups, setGroups] = useState(EMPTY_GROUPS);
  const [pushBreakdown, setPushBreakdown] = useState(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [applyingBatch, setApplyingBatch] = useState(false);
  const [establishing, setEstablishing] = useState(false);
  const [dismissingId, setDismissingId] = useState('');
  const [error, setError] = useState('');
  const [checkedIds, setCheckedIds] = useState([]);
  const [resultsBanner, setResultsBanner] = useState('');
  const [diffTarget, setDiffTarget] = useState(null);
  const [baselineConfirm, setBaselineConfirm] = useState(null);
  const scrollBodyRef = useRef(null);
  const closeBtnRef = useRef(null);
  const prevFocusRef = useRef(null);

  const loadLatest = useCallback(async (runIdOverride = undefined) => {
    const targetRunId = runIdOverride === undefined ? activeRunId : runIdOverride;
    setLoading(true);
    setError('');
    try {
      const res = await getLatestReconcileRun(targetRunId || null);
      setRun(res.run || null);
      setSupersededBy(res.superseded_by || null);
      setListedCounts(res.listed_counts || null);
      setStaleInfo({
        stale: Boolean(res.stale),
        lastAppliedAt: res.last_applied_at || null,
        ageSeconds: res.run_age_seconds ?? null
      });
      setGroups({ ...EMPTY_GROUPS(), ...(res.groups || {}) });
      setPushBreakdown(res.push_available_breakdown || null);
    } catch (e) {
      setError(e?.message || 'Failed to load reconcile run.');
    } finally {
      setLoading(false);
    }
  }, [activeRunId]);

  useEffect(() => {
    if (isOpen) {
      const nextRunId = initialRunId || null;
      setActiveRunId(nextRunId);
      prevFocusRef.current = document.activeElement;
      loadLatest(nextRunId);
      requestAnimationFrame(() => {
        if (scrollBodyRef.current) scrollBodyRef.current.scrollTop = 0;
        closeBtnRef.current?.focus?.();
      });
    } else if (prevFocusRef.current && typeof prevFocusRef.current.focus === 'function') {
      const toFocus = prevFocusRef.current;
      prevFocusRef.current = null;
      requestAnimationFrame(() => { toFocus.focus?.(); });
    }
  }, [isOpen, initialRunId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !diffTarget && !baselineConfirm) {
        e.stopPropagation();
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, diffTarget, baselineConfirm, onClose]);

  if (!isOpen) return null;

  const handleRunReconcile = async () => {
    setRunning(true);
    setError('');
    setResultsBanner('');
    setCheckedIds([]);
    try {
      const res = await runReconcileInventory({});
      setActiveRunId(null);
      setSupersededBy(null);
      setRun(res.run || { id: res.run_id, status: 'reviewed', total_items: res.counts.total, ...res.counts });
      if (res.listed_counts) setListedCounts(res.listed_counts);
      setStaleInfo({ stale: false, lastAppliedAt: null, ageSeconds: 0 });
      setGroups({ ...EMPTY_GROUPS(), ...(res.groups || {}) });
      setPushBreakdown(res.push_available_breakdown || null);
      setResultsBanner(res.message);
      if (scrollBodyRef.current) scrollBodyRef.current.scrollTop = 0;
    } catch (e) {
      setError(e?.message || 'Reconcile failed.');
    } finally {
      setRunning(false);
    }
  };

  const handleConfirmBaseline = async () => {
    if (!baselineConfirm) return;
    setEstablishing(true);
    setError('');
    setResultsBanner('');
    try {
      const payload = baselineConfirm.itemId ? { item_id: baselineConfirm.itemId } : { all: true };
      const res = await establishReconcileBaseline(payload);
      setResultsBanner(res?.message || `Baseline established for ${res?.established_count || 0} item(s).`);
      setBaselineConfirm(null);
      await loadLatest();
    } catch (e) {
      setError(e?.message || 'Failed to establish baseline.');
      setBaselineConfirm(null);
    } finally {
      setEstablishing(false);
    }
  };

  const handleDismissItem = async (row) => {
    if (!row?.item_id) return;
    setDismissingId(row.item_id);
    setError('');
    try {
      const res = await dismissReconcileFields({
        run_id: run?.id || undefined,
        item_id: row.item_id
      });
      setResultsBanner(res?.message || 'Dismissed diff fields.');
      await loadLatest();
    } catch (e) {
      setError(e?.message || 'Failed to dismiss item diff.');
    } finally {
      setDismissingId('');
    }
  };

  const toggleCheck = (itemId) => {
    setCheckedIds(prev => prev.includes(itemId) ? prev.filter(id => id !== itemId) : [...prev, itemId]);
  };

  const applyCheckedPulls = async () => {
    if (!run?.id || checkedIds.length === 0) return;
    setApplyingBatch(true);
    setError('');
    const outcomes = [];
    const pullRowsById = new Map((groups.pull_available || []).map(r => [r.item_id, r]));
    for (const itemId of checkedIds) {
      const rowMeta = pullRowsById.get(itemId);
      const clsWarnings = rowMeta?.field_summary?.classification?.warnings || [];
      if (Array.isArray(clsWarnings) && clsWarnings.length > 0) {
        outcomes.push(`${itemId}: SKIPPED (has warning(s) requiring review)`);
        continue;
      }
      try {
        await updateReconcileItemStatus({ run_id: run.id, item_id: itemId, apply_status: 'applying' }).catch(() => {});
        const preview = await previewEbaySync({ item_id: itemId, direction: 'pull' });
        if (preview.blocked_by_duplicate) {
          throw new Error((preview.duplicate_conflicts || []).map(c => c.message).join(' ') || 'Duplicate conflict');
        }
        if (preview.selected_fields_default.length === 0) {
          await updateReconcileItemStatus({ run_id: run.id, item_id: itemId, apply_status: 'no_changes' }).catch(() => {});
          outcomes.push(`${itemId}: no_changes`);
          continue;
        }
        const applied = await applyEbaySync({
          item_id: itemId,
          direction: 'pull',
          preview_token: preview.preview_token,
          selected_fields: preview.selected_fields_default,
          idempotency_key: `rec_${run.id}_${itemId}`
        });
        await updateReconcileItemStatus({
          run_id: run.id,
          item_id: itemId,
          apply_status: applied.no_changes ? 'no_changes' : 'applied',
          applied_fields: Array.isArray(applied.changed) ? applied.changed : preview.selected_fields_default,
          operation_id: applied.operation_id
        }).catch(() => {});
        outcomes.push(`${itemId}: ${applied.no_changes ? 'no_changes' : 'applied'} (${applied.operation_id || 'ok'})`);
      } catch (itemErr) {
        await updateReconcileItemStatus({
          run_id: run.id,
          item_id: itemId,
          apply_status: 'failed',
          error: itemErr?.message || 'Apply failed'
        }).catch(() => {});
        outcomes.push(`${itemId}: FAILED (${itemErr?.message || 'error'})`);
      }
    }
    setApplyingBatch(false);
    setCheckedIds([]);
    setResultsBanner(`Subset apply complete: ${outcomes.join('; ')}`);
    await loadLatest();
    onAnyApplied?.();
  };

  const countFor = (key) => (groups[key] || []).length;
  const runTimestamp = run?.completed_at || run?.started_at || null;

  const modalNode = (
    <div className="fixed inset-0 z-[65] flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Reconcile Review Queue">
      <div className="w-full max-w-5xl max-h-[92dvh] flex flex-col bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden">
        {/* Header (sticky & always visible) */}
        <div className="px-4 py-3 border-b border-slate-800 bg-slate-950/95 flex-shrink-0 sticky top-0 z-10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <GitCompare className="w-4 h-4 text-amber-400 flex-shrink-0" />
              <span>Reconcile Review Queue (Three-Way Baseline)</span>
            </h2>
            <p className="text-xs text-slate-200 mt-0.5">
              Compares Outpost and eBay against your last-established baseline snapshot. Read-only: writes nothing on scan.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
            <button
              type="button"
              disabled={running || applyingBatch || establishing}
              onClick={() => setBaselineConfirm({ itemId: null, label: 'all listed items with an eBay listing ID' })}
              className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-amber-500/35 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              <Database className="w-3.5 h-3.5" />
              <span>Establish baseline (All)</span>
            </button>
            <button
              type="button"
              disabled={running || applyingBatch || establishing}
              onClick={handleRunReconcile}
              className="px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>{running ? 'Running...' : 'Run Reconcile again'}</span>
            </button>
            <button ref={closeBtnRef} type="button" onClick={onClose} aria-label="Close reconcile queue" className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div ref={scrollBodyRef} className="p-3 sm:p-4 overflow-y-auto flex-1 space-y-3 text-xs">
          {/* Saved Run Metadata & Group Summary Pills */}
          {run && (
            <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="text-slate-200 min-w-0 break-all">
                  Saved run: <span className="font-mono text-white">{run.id}</span>
                </div>
                <div className="font-mono text-slate-200">
                  {runTimestamp ? `${formatEasternDateTime(runTimestamp)} (${formatRelativeAge(runTimestamp)})` : 'Fresh run'}
                </div>
              </div>
              {listedCounts && (
                <div className="text-[11px] text-slate-200">
                  <strong className="text-white font-mono">{run.total_items}</strong> compared
                  {listedCounts.listed_without_ebay_id > 0 && (
                    <span className="text-amber-200">
                      , <strong className="font-mono">{listedCounts.listed_without_ebay_id}</strong> excluded: Listed without eBay listing ID
                      ({(listedCounts.excluded_items || []).map(x => x.sku || x.item_id).join(', ')})
                    </span>
                  )}
                  <span className="text-slate-400"> | Inventory Listed: {listedCounts.listed_total} | Push SKUs eligible: {listedCounts.push_sku_eligible}</span>
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {GROUP_META.map(meta => (
                  <span key={meta.key} className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${meta.color}`}>
                    {meta.label}: {countFor(meta.key)}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Data warning banner for Listed items without eBay IDs (e.g. Rosas glove at $0) */}
          {listedCounts?.data_warnings?.length > 0 && (
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-100 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-bold text-[11px]">Inventory Data Warning (excluded from Reconcile)</div>
                {listedCounts.data_warnings.map((w, idx) => (
                  <div key={idx} className="text-[11px]">{w.message}</div>
                ))}
              </div>
            </div>
          )}

          {/* Historical / superseded run banner */}
          {supersededBy && run && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
                <span className="break-words">
                  Viewing historical run <strong className="font-mono text-white">{run.id}</strong>. Superseded by newer run{' '}
                  <strong className="font-mono text-white">{supersededBy.id}</strong> ({supersededBy.conflict_count} conflict(s), {supersededBy.error_count} error(s)
                  {supersededBy.conflicts_resolved ? ' - conflicts resolved' : ''}).
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveRunId(null);
                  loadLatest(null);
                }}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex-shrink-0 cursor-pointer"
              >
                Switch to Latest Run
              </button>
            </div>
          )}

          {/* Stale run banner */}
          {staleInfo.stale && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-300 flex-shrink-0 mt-0.5" />
              <span>
                This saved Reconcile run is stale: an applied change occurred at{' '}
                <strong>{formatEasternDateTime(staleInfo.lastAppliedAt)}</strong>. Click <strong>Run Reconcile again</strong> for a fresh comparison.
              </span>
            </div>
          )}

          {resultsBanner && (
            <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-100 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-300 flex-shrink-0 mt-0.5" />
              <span className="break-words">{resultsBanner}</span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-red-100 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-300 flex-shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {checkedIds.length > 0 && (
            <div className="p-2.5 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-cyan-100 font-semibold">{checkedIds.length} pull-eligible item(s) selected</span>
              <button
                type="button"
                disabled={applyingBatch}
                onClick={applyCheckedPulls}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-cyan-500 hover:bg-cyan-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {applyingBatch && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <ArrowDownLeft className="w-3.5 h-3.5" />
                <span>Pull {checkedIds.length} Selected from eBay</span>
              </button>
            </div>
          )}

          {loading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-slate-200">
              <Loader2 className="w-5 h-5 animate-spin text-amber-400" /> Loading saved queue...
            </div>
          ) : !run ? (
            <div className="p-8 text-center rounded-xl bg-slate-950/50 border border-slate-800 text-slate-200">
              No saved Reconcile run yet. Click <strong>Run Reconcile again</strong> to inspect listed items without writing anything.
            </div>
          ) : (
            GROUP_META.map(meta => {
              const items = groups[meta.key] || [];
              if (items.length === 0) return null;
              return (
                <div key={meta.key} className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border ${meta.color}`}>
                      <span>{meta.label}</span>
                      <span>({items.length})</span>
                    </div>
                    {meta.key === 'push_available' && pushBreakdown && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold" data-testid="reconcile-push-breakdown">
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                          Safe additions: {pushBreakdown.safe_additions}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-200 border border-sky-500/35">
                          Placeholder removals: {pushBreakdown.placeholder_removals}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-200 border border-amber-500/35">
                          Warnings (blocked): {pushBreakdown.warnings}
                        </span>
                        {pushBreakdown.known_non_persistence_only > 0 && (
                          <span className="px-2 py-0.5 rounded-full bg-slate-700/60 text-slate-200 border border-slate-500/40">
                            Known non-persistence only: {pushBreakdown.known_non_persistence_only}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {items.map(row => {
                      const fs = row.field_summary || row.diff?.field_summary || null;
                      const pullFields = fs?.pull_fields || [];
                      const pushFields = fs?.push_fields || [];
                      const conflictFields = fs?.conflict_fields || [];
                      const reorderedFields = fs?.reordered_only_fields || [];
                      const cls = fs?.classification || null;
                      const safeAdditions = Array.isArray(cls?.safe_additions) ? cls.safe_additions : [];
                      const placeholderRemovals = Array.isArray(cls?.placeholder_removals) ? cls.placeholder_removals : [];
                      const semanticRemovals = Array.isArray(cls?.semantic_removals) ? cls.semantic_removals : [];
                      const knownNonPersistence = Array.isArray(cls?.known_non_persistence) ? cls.known_non_persistence : [];
                      const clsWarnings = Array.isArray(cls?.warnings) ? cls.warnings : [];
                      const isBaselineMissing = meta.key === 'baseline_missing';
                      const canDismiss = !isBaselineMissing && (pullFields.length > 0 || pushFields.length > 0 || conflictFields.length > 0);

                      return (
                        <div
                          key={row.id || row.item_id}
                          className={`p-2.5 rounded-xl bg-slate-950/75 border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 ${
                            highlightItemId && row.item_id === highlightItemId
                              ? 'border-amber-400 ring-1 ring-amber-400/50'
                              : 'border-slate-800'
                          }`}
                        >
                          <div className="flex items-start gap-2 min-w-0">
                            {meta.key === 'pull_available' && row.apply_status !== 'applied' && (
                              <input
                                type="checkbox"
                                checked={checkedIds.includes(row.item_id)}
                                onChange={() => toggleCheck(row.item_id)}
                                className="mt-0.5 rounded border-slate-500 bg-slate-900 text-cyan-500"
                                aria-label={`Select ${row.title_snapshot || row.item_id}`}
                              />
                            )}
                            {meta.key === 'push_available' && row.apply_status !== 'applied' && (() => {
                              const blockedForBulk = clsWarnings.length > 0;
                              return (
                                <input
                                  type="checkbox"
                                  disabled={blockedForBulk}
                                  checked={false}
                                  onChange={() => {}}
                                  title={blockedForBulk
                                    ? 'Blocked from bulk push: review warnings / polluted aspects individually'
                                    : 'Use Push Diff to preview and apply changes'}
                                  className="mt-0.5 rounded border-slate-500 bg-slate-900 text-purple-500 disabled:opacity-40 disabled:cursor-not-allowed"
                                  aria-label={blockedForBulk
                                    ? `Bulk push blocked for ${row.title_snapshot || row.item_id}`
                                    : `Push candidate ${row.title_snapshot || row.item_id}`}
                                />
                              );
                            })()}
                            <div className="min-w-0 space-y-1">
                              <div className="font-semibold text-white break-words">{row.title_snapshot || row.item_id}</div>
                              <div className="text-[11px] font-mono text-slate-300 break-all">
                                {row.sku_snapshot || 'no SKU'} | #{row.ebay_listing_id || 'unlinked'} | status: <strong className="text-white">{row.apply_status}</strong>
                                {row.apply_operation_id ? ` (${row.apply_operation_id})` : ''}
                              </div>

                              {/* Explicit per-field direction badges (never collapses pull+push!) */}
                              {(pullFields.length > 0 || pushFields.length > 0 || conflictFields.length > 0 || reorderedFields.length > 0 || knownNonPersistence.length > 0) && (
                                <div className="flex flex-wrap gap-1">
                                  {conflictFields.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-200 border border-rose-500/35">
                                      Conflict: {conflictFields.join(', ')}
                                    </span>
                                  )}
                                  {pullFields.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-500/15 text-cyan-200 border border-cyan-500/35">
                                      Pull: {pullFields.join(', ')}
                                    </span>
                                  )}
                                  {pushFields.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-500/15 text-purple-200 border border-purple-500/35">
                                      Push: {pushFields.join(', ')}
                                    </span>
                                  )}
                                  {reorderedFields.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-200 border border-slate-600">
                                      Reordered: {reorderedFields.join(', ')}
                                    </span>
                                  )}
                                  {safeAdditions.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                                      Safe: {safeAdditions.length}
                                    </span>
                                  )}
                                  {placeholderRemovals.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-500/15 text-sky-200 border border-sky-500/35">
                                      Placeholder removals: {placeholderRemovals.join(', ')}
                                    </span>
                                  )}
                                  {semanticRemovals.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/15 text-cyan-200 border border-cyan-500/35">
                                      Semantic removals: {semanticRemovals.join(', ')}
                                    </span>
                                  )}
                                  {knownNonPersistence.length > 0 && (
                                    <span
                                      className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-700/60 text-slate-200 border border-slate-500/40"
                                      title="Field is known not to persist on eBay for this category/condition or was dismissed until Outpost changes."
                                    >
                                      Known non-persistence: {knownNonPersistence.map(k => (typeof k === 'string' ? k : k?.field)).filter(Boolean).join(', ')}
                                    </span>
                                  )}
                                  {clsWarnings.length > 0 && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40">
                                      Warnings: {clsWarnings.length} (review required)
                                    </span>
                                  )}
                                </div>
                              )}

                              {isBaselineMissing && (
                                <div className="text-[11px] text-amber-200">
                                  {row.baseline_reason || row.diff?.baseline_reason || 'No baseline snapshot established yet.'}
                                </div>
                              )}
                              {(row.error_message || row.apply_error) && (
                                <div className="text-[11px] text-red-200">{row.apply_error || row.error_message}</div>
                              )}
                              {row.diff?.sale_conflict && (
                                <div className="text-[11px] text-amber-200">{row.diff.sale_conflict.message}</div>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 flex-shrink-0">
                            {isBaselineMissing ? (
                              <button
                                type="button"
                                disabled={establishing}
                                onClick={() => setBaselineConfirm({ itemId: row.item_id, label: `"${row.title_snapshot || row.sku_snapshot || row.item_id}"` })}
                                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                <Database className="w-3 h-3" /> Establish baseline
                              </button>
                            ) : (
                              <>
                                {conflictFields.length > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() => setDiffTarget({
                                      item: { id: row.item_id, item_name: row.title_snapshot, ebay_listing_id: row.ebay_listing_id },
                                      direction: 'pull',
                                      initialSection: mapReconcileFieldToSection(conflictFields[0])
                                    })}
                                    className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer"
                                  >
                                    <GitCompare className="w-3 h-3" /> Resolve Conflict
                                  </button>
                                ) : (
                                  <>
                                    {(pullFields.length > 0 || pushFields.length === 0) && (
                                      <button
                                        type="button"
                                        onClick={() => setDiffTarget({
                                          item: { id: row.item_id, item_name: row.title_snapshot, ebay_listing_id: row.ebay_listing_id },
                                          direction: 'pull',
                                          initialSection: mapReconcileFieldToSection(pullFields[0])
                                        })}
                                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-600 flex items-center gap-1 cursor-pointer"
                                      >
                                        <Eye className="w-3 h-3" /> Pull Diff
                                      </button>
                                    )}
                                    {pushFields.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => setDiffTarget({
                                          item: { id: row.item_id, item_name: row.title_snapshot, ebay_listing_id: row.ebay_listing_id },
                                          direction: 'push',
                                          initialSection: mapReconcileFieldToSection(pushFields[0])
                                        })}
                                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-600 flex items-center gap-1 cursor-pointer"
                                      >
                                        <ArrowUpRight className="w-3 h-3" /> Push Diff
                                      </button>
                                    )}
                                  </>
                                )}
                                {canDismiss && (
                                  <button
                                    type="button"
                                    disabled={dismissingId === row.item_id}
                                    onClick={() => handleDismissItem(row)}
                                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                    title="Advance baseline to current values on both sides (audited)"
                                  >
                                    {dismissingId === row.item_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <EyeOff className="w-3 h-3" />}
                                    <span>Dismiss</span>
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {diffTarget && (
        <SyncDiffModal
          isOpen={true}
          item={diffTarget.item}
          direction={diffTarget.direction}
          initialSection={diffTarget.initialSection || null}
          allowDirectionSwitch={true}
          reconcileRunId={run?.id || null}
          onDismissed={async (res) => {
            if (res?.message) setResultsBanner(res.message);
            await loadLatest();
          }}
          onClose={() => setDiffTarget(null)}
          onApplied={async (res) => {
            if (res?.message) setResultsBanner(res.message);
            if (run?.id && diffTarget?.item?.id) {
              await updateReconcileItemStatus({
                run_id: run.id,
                item_id: diffTarget.item.id,
                apply_status: res.no_changes ? 'no_changes' : 'applied',
                applied_fields: Array.isArray(res.changed) ? res.changed : undefined,
                operation_id: res.operation_id
              }).catch(() => {});
            }
            await loadLatest();
            onAnyApplied?.();
          }}
        />
      )}

      <ConfirmModal
        isOpen={Boolean(baselineConfirm)}
        title="Establish Snapshot Baseline"
        message={
          baselineConfirm
            ? `Establish baseline for ${baselineConfirm.label}? This reads current Outpost and eBay values and stores both snapshots. It changes NO item field and nothing on eBay (and seeds attributes.ebay_title when blank so eBay title edits flag Push Available). A baseline_established audit record with item count and actor will be written.`
            : ''
        }
        confirmLabel="Establish baseline"
        variant="warning"
        zIndexClass="z-[80]"
        loading={establishing}
        onConfirm={handleConfirmBaseline}
        onCancel={() => setBaselineConfirm(null)}
      />
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
