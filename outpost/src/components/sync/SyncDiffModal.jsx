import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X, AlertTriangle, ShieldCheck, ArrowDownLeft, ArrowUpRight,
  ChevronDown, ChevronRight, Loader2, CheckCircle2, Lock, EyeOff
} from 'lucide-react';
import { previewEbaySync, applyEbaySync, dismissReconcileFields, updateReconcileItemStatus } from '../../utils/auctionApi';
import { buildDynamicSyncHeaderSummary, canonicalizeSelectedFields } from '../../../functions/utils/syncModel.js';
import {
  buildPatchForSelection,
  doesPushPatchDifferFromSelection,
  executeApplyWithAutoRecovery
} from '../../utils/syncDiffHelpers';
import { DiffFieldView } from './DiffFieldView';

function formatSummaryValue(val) {
  if (val === null || val === undefined || val === '') return '(empty)';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return String(val);
  if (typeof val === 'string') return val.length > 100 ? `${val.slice(0, 100)}...` : val;
  if (Array.isArray(val)) return `${val.length} item(s)`;
  if (typeof val === 'object') return `${Object.keys(val).length} key(s)`;
  return String(val);
}

function makeClientIdempotencyKey(prefix) {
  try {
    return `${prefix}_${crypto.randomUUID()}`;
  } catch (_) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * SyncDiffModal - Side-by-side Outpost vs eBay diff preview before any pull or push.
 * Renders sandboxed description previews, photo thumbnail grids, and aspects tables.
 * Readable at 375px width with WCAG AA contrast.
 */
export function SyncDiffModal({
  isOpen,
  item,
  direction = 'pull', // 'pull' | 'push'
  initialPreview = null,
  pushPatch = null,
  reconcileRunId = null,
  onDismissed,
  onClose,
  onApplied
}) {
  const [preview, setPreview] = useState(initialPreview);
  const [loading, setLoading] = useState(false);
  const [refreshingPreview, setRefreshingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [dismissingField, setDismissingField] = useState('');
  const [dismissingAll, setDismissingAll] = useState(false);
  const [error, setError] = useState('');
  const [staleNotice, setStaleNotice] = useState('');
  const [dismissNotice, setDismissNotice] = useState('');
  const [ackDescriptionDowngrade, setAckDescriptionDowngrade] = useState(false);
  const [partialResult, setPartialResult] = useState(null);
  const [selectedFields, setSelectedFields] = useState(() => {
    if (!initialPreview) return [];
    const validNames = new Set((initialPreview.changed_fields || []).map(f => f.field));
    return Array.isArray(initialPreview.selected_fields_default)
      ? initialPreview.selected_fields_default.filter(f => validNames.has(f))
      : [];
  });
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [expandedUnchanged, setExpandedUnchanged] = useState({});
  const [showProtected, setShowProtected] = useState(false);
  const scrollBodyRef = useRef(null);
  const closeBtnRef = useRef(null);
  const prevFocusRef = useRef(null);
  const previewRefreshReqIdRef = useRef(0);
  const tokenSelectedFieldsKeyRef = useRef('');

  useEffect(() => {
    if (isOpen) {
      prevFocusRef.current = document.activeElement;
      requestAnimationFrame(() => {
        if (scrollBodyRef.current) scrollBodyRef.current.scrollTop = 0;
        closeBtnRef.current?.focus?.();
      });
    } else if (prevFocusRef.current && typeof prevFocusRef.current.focus === 'function') {
      const toFocus = prevFocusRef.current;
      prevFocusRef.current = null;
      requestAnimationFrame(() => { toFocus.focus?.(); });
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);
  const [idemKey, setIdemKey] = useState('');

  const isPull = direction === 'pull';

  useEffect(() => {
    if (!isOpen) return;
    setError('');
    setStaleNotice('');
    setDismissNotice('');
    setAckDescriptionDowngrade(false);
    setShowUnchanged(false);
    setShowProtected(false);
    setRefreshingPreview(false);
    setIdemKey(makeClientIdempotencyKey(isPull ? 'pull' : 'push'));
    previewRefreshReqIdRef.current += 1;

    if (initialPreview) {
      setPreview(initialPreview);
      const validNames = new Set((initialPreview.changed_fields || []).map(f => f.field));
      const nextSelected = Array.isArray(initialPreview.selected_fields_default)
        ? initialPreview.selected_fields_default.filter(f => validNames.has(f))
        : [];
      setSelectedFields(nextSelected);
      tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
      return;
    }

    if (!item?.id) return;
    let active = true;
    const reqId = previewRefreshReqIdRef.current;
    setLoading(true);
    setPreview(null);
    tokenSelectedFieldsKeyRef.current = '';
    previewEbaySync({
      item_id: item.id,
      direction,
      ...(pushPatch && !isPull ? { patch: pushPatch } : {})
    })
      .then(async (res) => {
        if (!active || reqId !== previewRefreshReqIdRef.current) return;
        const validNames = new Set((res.changed_fields || []).map(f => f.field));
        const nextSelected = Array.isArray(res.selected_fields_default)
          ? res.selected_fields_default.filter(f => validNames.has(f))
          : [];
        if (!isPull && pushPatch && nextSelected.length > 0 && doesPushPatchDifferFromSelection(pushPatch, nextSelected)) {
          const scopedPatch = buildPatchForSelection(res, nextSelected, pushPatch, isPull);
          const aligned = await previewEbaySync({
            item_id: item.id,
            direction,
            selected_fields: nextSelected,
            ...(scopedPatch ? { patch: scopedPatch } : {})
          });
          if (!active || reqId !== previewRefreshReqIdRef.current) return;
          setPreview(aligned);
          setSelectedFields(nextSelected);
          tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
          return;
        }
        setPreview(res);
        setSelectedFields(nextSelected);
        tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
      })
      .catch((e) => {
        if (!active || reqId !== previewRefreshReqIdRef.current) return;
        setError(e?.message || 'Failed to build diff preview.');
      })
      .finally(() => {
        if (active && reqId === previewRefreshReqIdRef.current) setLoading(false);
      });
    return () => { active = false; };
  }, [isOpen, item?.id, direction, initialPreview, pushPatch, isPull]);

  const changedFields = useMemo(() => (Array.isArray(preview?.changed_fields) ? preview.changed_fields : []), [preview]);
  const unchangedFields = useMemo(() => (Array.isArray(preview?.unchanged_fields) ? preview.unchanged_fields : []), [preview]);
  const protectedFields = useMemo(() => (Array.isArray(preview?.protected_fields) ? preview.protected_fields : []), [preview]);

  if (!isOpen) return null;

  const refreshPreviewForSelection = async (nextSelected, basePreview) => {
    if (!item?.id || nextSelected.length === 0) {
      previewRefreshReqIdRef.current += 1;
      setRefreshingPreview(false);
      return;
    }
    const reqId = ++previewRefreshReqIdRef.current;
    setRefreshingPreview(true);
    setError('');
    try {
      const patchForSelection = buildPatchForSelection(basePreview, nextSelected, pushPatch, isPull);
      const refreshed = await previewEbaySync({
        item_id: item.id,
        direction,
        selected_fields: nextSelected,
        ...(patchForSelection ? { patch: patchForSelection } : {})
      });
      if (reqId !== previewRefreshReqIdRef.current) return;
      setPreview(refreshed);
      tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
    } catch (e) {
      if (reqId !== previewRefreshReqIdRef.current) return;
      setError(e?.message || 'Failed to refresh preview for selected fields.');
    } finally {
      if (reqId === previewRefreshReqIdRef.current) {
        setRefreshingPreview(false);
      }
    }
  };

  const toggleField = (fieldName) => {
    const nextSelected = selectedFields.includes(fieldName)
      ? selectedFields.filter(f => f !== fieldName)
      : [...selectedFields, fieldName];
    setSelectedFields(nextSelected);
    void refreshPreviewForSelection(nextSelected, preview);
  };

  const count = selectedFields.length;
  const fieldWord = count === 1 ? 'field' : 'fields';
  const applyLabel = isPull
    ? `Pull ${count} ${fieldWord} from eBay`
    : `Push ${count} ${fieldWord} to eBay`;

  const listingId = preview?.ebay_listing_id || item?.ebay_listing_id || 'unlinked';
  const blockedByDup = Boolean(preview?.blocked_by_duplicate);
  const descriptionSelected = selectedFields.includes('description');
  const blockedByGuard = !isPull && Boolean(preview?.blocked_by_guard) && descriptionSelected;
  const guardWarnings = !isPull && Array.isArray(preview?.warnings)
    ? preview.warnings.filter(w => w?.severity === 'blocking' || w?.code === 'CERT_PRESENT_PLACEHOLDER_COPY')
    : [];
  const downgradeWarning = !isPull && Array.isArray(preview?.warnings)
    ? preview.warnings.find(w => w?.code === 'DESCRIPTION_MATERIAL_DOWNGRADE')
    : null;
  const descFieldMeta = !isPull ? changedFields.find(f => f.field === 'description')?.meta : null;
  const hasDowngradeWarning = Boolean(!isPull && (downgradeWarning || descFieldMeta?.downgrade_detected));
  const requiresDowngradeAck = Boolean(hasDowngradeWarning && descriptionSelected);
  const applyBlocked = blockedByDup || blockedByGuard || (requiresDowngradeAck && !ackDescriptionDowngrade);

  const handleDismissField = async (fieldName) => {
    if (!item?.id) return;
    setDismissingField(fieldName);
    setError('');
    setDismissNotice('');
    try {
      const res = await dismissReconcileFields({
        run_id: reconcileRunId || undefined,
        item_id: item.id,
        fields: [fieldName]
      });
      setDismissNotice(res?.message || `Dismissed ${fieldName}; baseline advanced.`);
      setSelectedFields(prev => prev.filter(f => f !== fieldName));
      onDismissed?.(res);
    } catch (e) {
      setError(e?.message || `Failed to dismiss ${fieldName}.`);
    } finally {
      setDismissingField('');
    }
  };

  const handleMarkSynced = async () => {
    if (!item?.id || !reconcileRunId) return;
    setDismissingAll(true);
    setError('');
    setDismissNotice('');
    try {
      const res = await dismissReconcileFields({
        run_id: reconcileRunId,
        item_id: item.id
      });
      if (res?.no_changes) {
        await updateReconcileItemStatus({
          run_id: reconcileRunId,
          item_id: item.id,
          apply_status: 'no_changes'
        }).catch(() => {});
      }
      onDismissed?.(res);
      onClose?.();
    } catch (e) {
      setError(e?.message || 'Failed to mark row synced.');
    } finally {
      setDismissingAll(false);
    }
  };

  const handleApply = async () => {
    if (!preview?.preview_token || count === 0 || applyBlocked || refreshingPreview) return;
    setApplying(true);
    setError('');
    setStaleNotice('');
    try {
      let activePreview = preview;
      const currentKey = (canonicalizeSelectedFields(selectedFields) || []).join(',');
      if (tokenSelectedFieldsKeyRef.current !== currentKey) {
        const patchForSelection = buildPatchForSelection(activePreview, selectedFields, pushPatch, isPull);
        const refreshed = await previewEbaySync({
          item_id: item.id,
          direction,
          selected_fields: selectedFields,
          ...(patchForSelection ? { patch: patchForSelection } : {})
        });
        activePreview = refreshed;
        setPreview(refreshed);
        tokenSelectedFieldsKeyRef.current = currentKey;
      }

      const outcome = await executeApplyWithAutoRecovery({
        itemId: item.id,
        direction,
        preview: activePreview,
        selectedFields,
        pushPatch,
        idempotencyKey: idemKey,
        makeIdempotencyKey: makeClientIdempotencyKey,
        previewFn: previewEbaySync,
        applyFn: (payload) => applyEbaySync(
          requiresDowngradeAck && ackDescriptionDowngrade
            ? { ...payload, acknowledge_description_downgrade: true }
            : payload
        ),
        onPreviewRefreshed: (refreshedPreview, nextSelected) => {
          setPreview(refreshedPreview);
          tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
        },
        onStaleDiffChanged: (refreshedPreview, nextSelected, notice) => {
          setPreview(refreshedPreview);
          setSelectedFields(nextSelected);
          setAckDescriptionDowngrade(false);
          tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
          setIdemKey(makeClientIdempotencyKey(isPull ? 'pull' : 'push'));
          setStaleNotice(notice);
        },
        maxRetries: 1
      });

      if (outcome.status === 'applied') {
        const res = outcome.response || {};
        if (res.partial || res.status === 'partial' || (Array.isArray(res.failed_fields) && res.failed_fields.length > 0)) {
          setPartialResult(res);
          onApplied?.(res);
          return;
        }
        setPartialResult(null);
        onApplied?.(res);
        onClose?.();
      }
    } catch (e) {
      if (Array.isArray(e?.failed_fields) || Array.isArray(e?.retry_guidance)) {
        setPartialResult({
          status: 'failed',
          applied_fields: e.applied_fields || [],
          failed_fields: e.failed_fields || [],
          unpersisted_fields: e.unpersisted_fields || [],
          retry_guidance: e.retry_guidance || [],
          message: e?.message || 'Push failed.'
        });
      }
      setError(e?.message || 'Operation failed.');
    } finally {
      setApplying(false);
    }
  };

  const modalNode = (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={isPull ? 'Pull from eBay Preview' : 'Push to eBay Preview'}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="w-full max-w-4xl max-h-[92dvh] flex flex-col bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden">
        {/* Header (sticky & always visible) */}
        <div className="px-4 py-3 border-b border-slate-800 flex-shrink-0 sticky top-0 z-10 flex items-start justify-between gap-3 bg-slate-950/95">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              {isPull ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-cyan-500/15 text-cyan-200 border border-cyan-500/35">
                  <ArrowDownLeft className="w-3.5 h-3.5" /> Pull from eBay
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                  <ArrowUpRight className="w-3.5 h-3.5" /> Push to eBay
                </span>
              )}
              <span className="text-[11px] font-mono text-slate-300">Listing #{listingId}</span>
            </div>
            <h2 className="text-sm font-bold text-white mt-1 break-words">
              {preview?.title || item?.item_name || 'Item Diff Preview'}
            </h2>
            <p className="text-xs text-slate-200 mt-0.5">
              {isPull
                ? 'Source: eBay -> Destination: Outpost. Outpost-only fields are protected and will not change.'
                : 'Source: Outpost -> Destination: eBay. Price, quantity, shipping, and photos are protected unless selected.'}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            disabled={applying}
            aria-label="Close diff preview"
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 flex-shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div ref={scrollBodyRef} className="p-3 sm:p-4 overflow-y-auto flex-1 space-y-3 text-xs">
          {loading && (
            <div className="flex items-center justify-center py-12 gap-2 text-slate-200">
              <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
              <span>Comparing Outpost with live eBay...</span>
            </div>
          )}

          {staleNotice && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-300" />
              <span>{staleNotice}</span>
            </div>
          )}

          {dismissNotice && (
            <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-100 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-300" />
              <span>{dismissNotice}</span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-red-100 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-300" />
              <span>{error}</span>
            </div>
          )}

          {!loading && preview && (
            <>
              {/* Plain-language dynamic confirm banner */}
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 font-medium">
                {buildDynamicSyncHeaderSummary({
                  direction,
                  listingId,
                  selectedFields,
                  changedFields
                })}
              </div>

              {/* Duplicate block */}
              {blockedByDup && (
                <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-red-100 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <Lock className="w-4 h-4 text-red-300" /> Blocked by duplicate record
                  </div>
                  {(preview.duplicate_conflicts || []).map((c, idx) => (
                    <p key={idx} className="text-[11px]">{c.message}</p>
                  ))}
                </div>
              )}

              {/* Per-field partial apply / read-back summary (AI-008 Issue 12) */}
              {partialResult && (
                <div
                  className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/45 text-amber-100 space-y-2"
                  data-testid="sync-diff-partial-result"
                >
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-300" />
                    <span>{partialResult.status === 'partial' ? 'Partial Push Applied' : 'Push Failed Per-Field Report'}</span>
                  </div>
                  {(partialResult.applied_fields || []).length > 0 && (
                    <div className="text-[11px] text-emerald-200">
                      Applied: {partialResult.applied_fields.join(', ')}
                    </div>
                  )}
                  {(partialResult.unpersisted_fields || []).length > 0 && (
                    <div className="text-[11px] text-amber-200">
                      Unpersisted (read-back mismatch): {partialResult.unpersisted_fields.map(u => u.field).join(', ')}
                    </div>
                  )}
                  {(partialResult.failed_fields || []).length > 0 && (
                    <div className="text-[11px] text-rose-200">
                      Failed: {partialResult.failed_fields.map(f => `${f.field} (${f.phase})`).join(', ')}
                    </div>
                  )}
                  {(partialResult.retry_guidance || []).length > 0 && (
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-amber-100">
                      {partialResult.retry_guidance.map((g, idx) => (
                        <li key={idx}>{g.message}</li>
                      ))}
                    </ul>
                  )}
                  {(partialResult.failed_fields || []).some(f => f.retryable) && (
                    <button
                      type="button"
                      onClick={() => {
                        const retryOnly = (partialResult.failed_fields || []).filter(f => f.retryable).map(f => f.field);
                        setSelectedFields(retryOnly);
                        setPartialResult(null);
                        setError('');
                      }}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                    >
                      Retry Failed Fields
                    </button>
                  )}
                </div>
              )}

              {/* Server guardrail hard-block banner (AI-008 Issue 6) */}
              {!isPull && preview.blocked_by_guard && (
                <div
                  className="p-3 rounded-xl bg-red-500/15 border border-red-500/45 text-red-100 space-y-1"
                  data-testid="sync-diff-blocked-guard"
                >
                  <div className="font-bold flex items-center gap-1.5">
                    <Lock className="w-4 h-4 text-red-300" />
                    <span>
                      {`Push blocked by safety guard${preview.push_blocked_reason ? ` (${preview.push_blocked_reason})` : ''}`}
                    </span>
                  </div>
                  {guardWarnings.length > 0 ? guardWarnings.map((w, idx) => (
                    <p key={`gw-${idx}`} className="text-[11px]">{w.message || String(w)}</p>
                  )) : (
                    <p className="text-[11px]">
                      This item cannot push description copy containing placeholder text while a canonical cert number exists.
                    </p>
                  )}
                  {descriptionSelected && (
                    <p className="text-[11px] font-semibold text-red-200">
                      Uncheck Description to push other eligible fields, or fix the description copy first.
                    </p>
                  )}
                </div>
              )}

              {/* Sale conflict safeguard */}
              {preview.sale_conflict && (
                <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-300" /> Status / Sale Conflict (No Sale Auto-Created)
                  </div>
                  <p className="text-[11px]">{preview.sale_conflict.message}</p>
                </div>
              )}

              {/* Preview warnings (AI-004 semantic guardrails, Brand omission, read-back warnings) */}
              {Array.isArray(preview.warnings) && preview.warnings.length > 0 && (
                <div
                  className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-100 space-y-1"
                  data-testid="sync-diff-warnings"
                >
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-300" /> Warnings &amp; Guardrail Notices ({preview.warnings.length})
                  </div>
                  {preview.warnings.map((w, idx) => (
                    <p key={`pw-${idx}`} className="text-[11px]">
                      {w.code ? `[${w.code}] ` : ''}{w.message || String(w)}
                    </p>
                  ))}
                </div>
              )}

              {/* Reconcile classification split (safe additions vs placeholder removals vs warnings) */}
              {preview.classification && (
                <div className="flex flex-wrap gap-1.5 text-[11px]" data-testid="sync-diff-classification">
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-200 border border-emerald-500/35 font-semibold">
                    Safe additions: {(preview.classification.safe_additions || []).length}
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-200 border border-sky-500/35 font-semibold">
                    Placeholder removals: {(preview.classification.placeholder_removals || []).length}
                  </span>
                  {(preview.classification.semantic_removals || []).length > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-200 border border-cyan-500/35 font-semibold">
                      Semantic removals: {(preview.classification.semantic_removals || []).length}
                    </span>
                  )}
                  {(preview.classification.known_non_persistence || []).length > 0 && (
                    <span
                      className="px-2 py-0.5 rounded-full bg-slate-700/60 text-slate-200 border border-slate-500/40 font-semibold"
                      title="Excluded from conflicts and safe additions because eBay does not persist this field or it was dismissed until Outpost changes."
                    >
                      Known non-persistence: {(preview.classification.known_non_persistence || []).map(k => (typeof k === 'string' ? k : k?.field)).filter(Boolean).join(', ')}
                    </span>
                  )}
                  <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-200 border border-amber-500/35 font-semibold">
                    Warnings (review): {(preview.classification.warnings || []).length}
                  </span>
                </div>
              )}

              {/* Changed fields */}
              <div className="space-y-2">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-200">
                  Changed Fields ({changedFields.length})
                </div>
                {changedFields.length === 0 ? (
                  <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-semibold text-emerald-100">Already in sync with live eBay.</div>
                      <div className="text-[11px] text-emerald-200/90">
                        No field differences detected after normalization.
                        {reconcileRunId ? ' Use "Already in sync - Mark synced" below to clear this stale reconcile row.' : ''}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {changedFields.map(f => {
                      const checked = selectedFields.includes(f.field);
                      const canDismissField = Boolean(reconcileRunId) && ['title', 'description', 'condition_description', 'aspects', 'category_id', 'condition', 'current_list_price', 'quantity', 'image_urls', 'listing_status', 'cert_number', 'authenticator'].includes(f.field);
                      return (
                        <div
                          key={f.field}
                          className={`p-3 rounded-xl border transition-colors ${
                            f.conflict
                              ? 'bg-red-950/30 border-red-500/40'
                              : checked
                                ? 'bg-slate-800/80 border-amber-500/40'
                                : 'bg-slate-950/60 border-slate-800'
                          }`}
                        >
                          <div className="flex items-start gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={f.protected && isPull}
                              onChange={() => toggleField(f.field)}
                              onClick={(e) => e.stopPropagation()}
                              className="mt-1 rounded border-slate-500 bg-slate-900 text-amber-500 focus:ring-amber-400 cursor-pointer"
                              aria-label={`Select ${f.label}`}
                            />
                            <div className="flex-1 min-w-0 space-y-2">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="font-bold text-white">{f.label}</span>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-700 text-slate-100">
                                    {(f.ownership || 'shared').replace(/_/g, ' ')}
                                  </span>
                                  {f.conflict && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-500/20 text-red-200 border border-red-500/35">
                                      conflict
                                    </span>
                                  )}
                                  {canDismissField && (
                                    <button
                                      type="button"
                                      disabled={dismissingField === f.field}
                                      onClick={() => handleDismissField(f.field)}
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 cursor-pointer disabled:opacity-50"
                                      title="Advance baseline for this field to current values on both sides (audited)"
                                    >
                                      {dismissingField === f.field ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <EyeOff className="w-2.5 h-2.5" />}
                                      <span>Dismiss</span>
                                    </button>
                                  )}
                                </div>
                              </div>

                              <DiffFieldView
                                field={f.field}
                                outpostValue={f.outpost_value}
                                ebayValue={f.ebay_value}
                              />

                              {/* Risk flags */}
                              {Array.isArray(f.risk_flags) && f.risk_flags.length > 0 && (
                                <div className="space-y-1">
                                  {f.risk_flags.map((rf, i) => (
                                    <div
                                      key={i}
                                      className="px-2 py-1 rounded-lg bg-amber-500/15 border border-amber-500/35 text-amber-100 text-[11px] flex items-start gap-1.5"
                                    >
                                      <AlertTriangle className="w-3.5 h-3.5 text-amber-300 flex-shrink-0 mt-0.5" />
                                      <span>{rf.message}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Materially richer live copy downgrade confirmation (AI-008 Issue 6) */}
              {hasDowngradeWarning && (
                <div
                  className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/45 text-amber-100 space-y-2"
                  data-testid="sync-diff-downgrade-ack"
                >
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-300" />
                    <span>Materially richer live copy detected</span>
                  </div>
                  <p className="text-[11px]">
                    {downgradeWarning?.message || 'Outbound description is materially shorter or drops verified live tokens compared to eBay.'}
                  </p>
                  {requiresDowngradeAck ? (
                    <label className="flex items-start gap-2 text-[11px] text-amber-50 font-semibold cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ackDescriptionDowngrade}
                        onChange={(e) => setAckDescriptionDowngrade(e.target.checked)}
                        onClick={(e) => e.stopPropagation()}
                        data-testid="sync-diff-downgrade-ack-checkbox"
                        className="mt-0.5 rounded border-amber-400/70 bg-slate-950 text-amber-400 cursor-pointer"
                      />
                      <span>I acknowledge this push replaces richer live eBay copy and want to proceed.</span>
                    </label>
                  ) : (
                    <p className="text-[11px] text-amber-200">
                      Description is unchecked by default to protect live copy. Checking Description requires explicit confirmation.
                    </p>
                  )}
                </div>
              )}

              {/* Unchanged fields (collapsed by default) */}
              {unchangedFields.length > 0 && (
                <div className="border border-slate-800 rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowUnchanged(v => !v)}
                    className="w-full px-3 py-2 flex items-center justify-between bg-slate-950/60 text-slate-200 hover:text-white text-[11px] font-semibold cursor-pointer"
                  >
                    <span>Unchanged Fields ({unchangedFields.length})</span>
                    {showUnchanged ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  </button>
                  {showUnchanged && (
                    <div className="p-3 space-y-1.5 bg-slate-950/30">
                      {unchangedFields.map(f => {
                        const isExpandable = f.field === 'aspects' || f.field === 'description' || f.field === 'image_urls';
                        const isOpenRow = Boolean(expandedUnchanged[f.field]);
                        return (
                          <div key={f.field} className="border-b border-slate-800/60 pb-1.5 last:border-0 last:pb-0">
                            {isExpandable ? (
                              <button
                                type="button"
                                onClick={() => setExpandedUnchanged(prev => ({ ...prev, [f.field]: !prev[f.field] }))}
                                aria-expanded={isOpenRow}
                                className="w-full flex items-center justify-between gap-2 text-[11px] text-slate-200 hover:text-white cursor-pointer text-left py-0.5"
                              >
                                <span className="font-medium text-white flex items-center gap-1">
                                  {isOpenRow ? <ChevronDown className="w-3.5 h-3.5 text-amber-300" /> : <ChevronRight className="w-3.5 h-3.5 text-slate-300" />}
                                  <span>{f.label}</span>
                                </span>
                                <span className="font-mono text-slate-300 truncate max-w-[55%]">{formatSummaryValue(f.outpost_value)}</span>
                              </button>
                            ) : (
                              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-200 py-0.5">
                                <span className="font-medium text-white">{f.label}</span>
                                <span className="font-mono text-slate-300 truncate max-w-[60%]">{formatSummaryValue(f.outpost_value)}</span>
                              </div>
                            )}
                            {isExpandable && isOpenRow && (
                              <div className="mt-2 pl-2">
                                <DiffFieldView
                                  field={f.field}
                                  outpostValue={f.outpost_value}
                                  ebayValue={f.ebay_value}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Protected Outpost-only fields on pull (never overwritten) */}
              {isPull && protectedFields.length > 0 && (
                <div className="border border-slate-800 rounded-xl overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowProtected(v => !v)}
                    className="w-full px-3 py-2 flex items-center justify-between bg-slate-950/60 text-slate-200 hover:text-white text-[11px] font-semibold cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                      Protected Outpost-Only Fields ({protectedFields.length} - never overwritten)
                    </span>
                    {showProtected ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  </button>
                  {showProtected && (
                    <div className="p-3 space-y-1.5 bg-slate-950/30">
                      {protectedFields.map(f => (
                        <div key={f.field} className="flex items-center justify-between gap-2 text-[11px] text-slate-200">
                          <span className="font-mono text-slate-300">{f.field}</span>
                          <span className="font-mono text-white truncate max-w-[60%]">{formatSummaryValue(f.outpost_value)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-slate-800 bg-slate-950/70 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={applying || dismissingAll}
            className="w-full sm:w-auto px-4 py-2 rounded-xl text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-600 cursor-pointer"
          >
            {changedFields.length === 0 && !loading && preview ? 'Close' : 'Cancel (writes nothing)'}
          </button>
          {!loading && preview && changedFields.length === 0 && !blockedByDup ? (
            reconcileRunId ? (
              <button
                type="button"
                disabled={dismissingAll}
                onClick={handleMarkSynced}
                className="w-full sm:w-auto px-4 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 disabled:opacity-50 cursor-pointer"
              >
                {dismissingAll ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                <span>{dismissingAll ? 'Clearing...' : 'Already in sync - Mark synced'}</span>
              </button>
            ) : (
              <span className="w-full sm:w-auto px-4 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Already in sync (0 changes)</span>
              </span>
            )
          ) : (
            <button
              type="button"
              disabled={loading || refreshingPreview || applying || !preview || applyBlocked || count === 0}
              onClick={handleApply}
              className={`w-full sm:w-auto px-4 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer ${
                isPull
                  ? 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
              }`}
            >
              {(applying || refreshingPreview) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{applying ? 'Applying...' : (refreshingPreview ? 'Updating preview...' : applyLabel)}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
