import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X, AlertTriangle, ShieldCheck, ArrowDownLeft, ArrowUpRight,
  ChevronDown, ChevronRight, Loader2, CheckCircle2, Lock, EyeOff
} from 'lucide-react';
import { previewEbaySync, applyEbaySync, dismissReconcileFields, updateReconcileItemStatus } from '../../utils/auctionApi';
import { buildDynamicSyncHeaderSummary, canonicalizeSelectedFields } from '../../../functions/utils/syncModel.js';
import {
  buildCanonicalComparison,
  buildCanonicalInSyncSummary
} from '../../utils/canonicalFieldModel';
import {
  buildPatchForSelection,
  doesPushPatchDifferFromSelection,
  executeApplyWithAutoRecovery
} from '../../utils/syncDiffHelpers';
import { DiffFieldView } from './DiffFieldView';
import { ListingSectionBoard } from '../listing/ListingSectionBoard';
import {
  LISTING_SECTIONS,
  SECTION_BY_KEY,
  mapReconcileFieldToSection,
  formatConditionDisplay
} from '../../utils/listingSections';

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
  initialSection = null,
  conflictGuidance = null,
  allowDirectionSwitch = true,
  onDismissed,
  onClose,
  onApplied
}) {
  const [activeDirection, setActiveDirection] = useState(direction);
  const [preview, setPreview] = useState(initialPreview);
  const [loading, setLoading] = useState(false);
  const [refreshingPreview, setRefreshingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [sectionBusyKey, setSectionBusyKey] = useState('');
  const [dismissingField, setDismissingField] = useState('');
  const [dismissingAll, setDismissingAll] = useState(false);
  const [error, setError] = useState('');
  const [staleNotice, setStaleNotice] = useState('');
  const [dismissNotice, setDismissNotice] = useState('');
  const [ackDescriptionDowngrade, setAckDescriptionDowngrade] = useState(false);
  const [partialResult, setPartialResult] = useState(null);
  const [finalDrafts, setFinalDrafts] = useState({});
  const [openSections, setOpenSections] = useState(() => new Set(initialSection ? [initialSection] : []));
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

  const isPull = activeDirection === 'pull';

  useEffect(() => {
    if (!isOpen) return;
    const initialIsPull = direction === 'pull';
    setActiveDirection(direction);
    setFinalDrafts({});
    setSectionBusyKey('');
    setOpenSections(new Set(initialSection ? [initialSection] : []));
    setError('');
    setStaleNotice('');
    setDismissNotice('');
    setAckDescriptionDowngrade(false);
    setShowUnchanged(false);
    setShowProtected(false);
    setRefreshingPreview(false);
    setIdemKey(makeClientIdempotencyKey(initialIsPull ? 'pull' : 'push'));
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
      ...(pushPatch && !initialIsPull ? { patch: pushPatch } : {})
    })
      .then(async (res) => {
        if (!active || reqId !== previewRefreshReqIdRef.current) return;
        const validNames = new Set((res.changed_fields || []).map(f => f.field));
        const nextSelected = Array.isArray(res.selected_fields_default)
          ? res.selected_fields_default.filter(f => validNames.has(f))
          : [];
        if (!initialIsPull && pushPatch && nextSelected.length > 0 && doesPushPatchDifferFromSelection(pushPatch, nextSelected)) {
          const scopedPatch = buildPatchForSelection(res, nextSelected, pushPatch, initialIsPull);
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
  }, [isOpen, item?.id, direction, initialPreview, pushPatch]);

  const changedFields = useMemo(() => (Array.isArray(preview?.changed_fields) ? preview.changed_fields : []), [preview]);
  const unchangedFields = useMemo(() => (Array.isArray(preview?.unchanged_fields) ? preview.unchanged_fields : []), [preview]);
  const protectedFields = useMemo(() => (Array.isArray(preview?.protected_fields) ? preview.protected_fields : []), [preview]);
  const canonicalComparison = useMemo(() => {
    if (preview?.canonical && preview.canonical.counts) return preview.canonical;
    return buildCanonicalComparison({
      fields: preview?.fields || [],
      direction: activeDirection,
      fieldSyncStatus: preview?.field_sync_status || null
    });
  }, [preview, activeDirection]);
  const canonicalInSyncCopy = useMemo(
    () => buildCanonicalInSyncSummary(canonicalComparison),
    [canonicalComparison]
  );
  const notComparedFields = useMemo(
    () => (Array.isArray(canonicalComparison?.not_compared) ? canonicalComparison.not_compared : []),
    [canonicalComparison]
  );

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
      const res = await previewEbaySync({
        item_id: item.id,
        direction: activeDirection,
        selected_fields: nextSelected,
        ...(patchForSelection ? { patch: patchForSelection } : {})
      });
      if (reqId !== previewRefreshReqIdRef.current) return;
      setPreview(res);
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

  // Cover Mismatch fix inside the preview: select Photos so the cover is replaced on apply.
  const handleFixCover = () => {
    setSelectedFields(prev => (prev.includes('image_urls') ? prev : [...prev, 'image_urls']));
  };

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
          direction: activeDirection,
          selected_fields: selectedFields,
          ...(patchForSelection ? { patch: patchForSelection } : {})
        });
        activePreview = refreshed;
        setPreview(refreshed);
        tokenSelectedFieldsKeyRef.current = currentKey;
      }

      const outcome = await executeApplyWithAutoRecovery({
        itemId: item.id,
        direction: activeDirection,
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

  const toggleSectionOpen = (sectionKey) => {
    setOpenSections(prev => {
      const next = new Set(prev);
      if (next.has(sectionKey)) next.delete(sectionKey);
      else next.add(sectionKey);
      return next;
    });
  };

  const handleSectionPull = async (section, sectionFields) => {
    const targetFields = (sectionFields.map(f => f.field).filter(f => section.pullFields.includes(f)));
    if (!item?.id || targetFields.length === 0) return;
    setSectionBusyKey(`pull:${section.key}`);
    setError('');
    try {
      const pullPreview = (activeDirection === 'pull' && preview?.preview_token && tokenSelectedFieldsKeyRef.current === (canonicalizeSelectedFields(targetFields) || []).join(','))
        ? preview
        : await previewEbaySync({
          item_id: item.id,
          direction: 'pull',
          selected_fields: targetFields
        });
      const res = await applyEbaySync({
        item_id: item.id,
        direction: 'pull',
        preview_token: pullPreview.preview_token,
        selected_fields: targetFields,
        idempotency_key: makeClientIdempotencyKey(`pull_${section.key}`)
      });
      onApplied?.(res);
      onClose?.();
    } catch (e) {
      setError(e?.message || `Failed to pull ${section.title}.`);
    } finally {
      setSectionBusyKey('');
    }
  };

  const handleSectionPushPreview = async (section, sectionFields) => {
    const targetFields = sectionFields.map(f => f.field).filter(f => section.pushFields.includes(f));
    if (!item?.id || targetFields.length === 0) return;
    setSectionBusyKey(`push:${section.key}`);
    setError('');
    try {
      const nextPatch = {};
      for (const f of sectionFields) {
        if (!targetFields.includes(f.field)) continue;
        const draftVal = Object.prototype.hasOwnProperty.call(finalDrafts, f.field)
          ? finalDrafts[f.field]
          : (f.outpost_value ?? '');
        if (draftVal !== '' && draftVal !== null && draftVal !== undefined) {
          nextPatch[f.field] = draftVal;
        }
      }
      const fresh = await previewEbaySync({
        item_id: item.id,
        direction: 'push',
        selected_fields: targetFields,
        ...(Object.keys(nextPatch).length > 0 ? { patch: nextPatch } : {})
      });
      setActiveDirection('push');
      setPreview(fresh);
      setSelectedFields(targetFields);
      tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(targetFields) || []).join(',');
      setIdemKey(makeClientIdempotencyKey(`push_${section.key}`));
      setOpenSections(prev => {
        const next = new Set(prev);
        next.add(section.key);
        return next;
      });
      setStaleNotice(`Preview ready for ${section.title}: $0.00 to check. Review exact before/after below and click Push to confirm.`);
    } catch (e) {
      setError(e?.message || `Failed to build push preview for ${section.title}.`);
    } finally {
      setSectionBusyKey('');
    }
  };

  const handleSwitchDirection = (nextDirection) => {
    if (!item?.id || (nextDirection !== 'pull' && nextDirection !== 'push')) return;
    if (activeDirection === nextDirection) return;
    const reqId = ++previewRefreshReqIdRef.current;
    setActiveDirection(nextDirection);
    setLoading(true);
    setPreview(null);
    setSelectedFields([]);
    setError('');
    setStaleNotice('');
    setAckDescriptionDowngrade(false);
    setIdemKey(makeClientIdempotencyKey(nextDirection));
    tokenSelectedFieldsKeyRef.current = '';
    previewEbaySync({
      item_id: item.id,
      direction: nextDirection,
      ...(nextDirection === 'push' && pushPatch ? { patch: pushPatch } : {})
    })
      .then((res) => {
        if (reqId !== previewRefreshReqIdRef.current) return;
        const validNames = new Set((res?.changed_fields || []).map(f => f.field));
        const nextSelected = Array.isArray(res?.selected_fields_default)
          ? res.selected_fields_default.filter(f => validNames.has(f))
          : [];
        setPreview(res);
        setSelectedFields(nextSelected);
        tokenSelectedFieldsKeyRef.current = (canonicalizeSelectedFields(nextSelected) || []).join(',');
      })
      .catch((e) => {
        if (reqId !== previewRefreshReqIdRef.current) return;
        setError(e?.message || `Failed to load ${nextDirection} preview.`);
      })
      .finally(() => {
        if (reqId === previewRefreshReqIdRef.current) setLoading(false);
      });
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
              $0.00 to check. Nothing changes on eBay until you confirm.{' '}
              {isPull
                ? 'Source: eBay -> Destination: Outpost (protected Outpost-only fields never change).'
                : 'Source: Outpost -> Destination: eBay (protected fields stay untouched unless selected).'}
            </p>
            {allowDirectionSwitch && item?.id && (
              <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                <button
                  type="button"
                  data-testid="sync-mode-pull-btn"
                  onClick={() => handleSwitchDirection('pull')}
                  className={`px-2 py-0.5 rounded text-[10.5px] font-bold border cursor-pointer ${
                    isPull ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                  }`}
                >
                  Pull mode
                </button>
                <button
                  type="button"
                  data-testid="sync-mode-push-btn"
                  onClick={() => handleSwitchDirection('push')}
                  className={`px-2 py-0.5 rounded text-[10.5px] font-bold border cursor-pointer ${
                    !isPull ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                  }`}
                >
                  Push mode
                </button>
              </div>
            )}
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
              {/* Plain-English Conflict Guidance (from Attention / Reconcile) */}
              {conflictGuidance && (
                <div
                  data-testid="sync-diff-conflict-guidance"
                  className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-100 space-y-1 text-[11px]"
                >
                  <div className="font-bold text-amber-200">{conflictGuidance.consequence}</div>
                  <div className="text-slate-200">{conflictGuidance.recommendation}</div>
                </div>
              )}

              {/* Plain-language dynamic confirm banner */}
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 font-medium">
                {buildDynamicSyncHeaderSummary({
                  direction: activeDirection,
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
                      onClick={async () => {
                        const retryOnly = (partialResult.failed_fields || []).filter(f => f.retryable).map(f => f.field);
                        setIdemKey(makeClientIdempotencyKey(`retry_${activeDirection}`));
                        setSelectedFields(retryOnly);
                        setPartialResult(null);
                        setError('');
                        await refreshPreviewForSelection(retryOnly, null);
                      }}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                    >
                      Retry Failed Fields (Fresh Preview)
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

              {/* Unified Section Comparison Board (reuses shared ListingSectionCard) */}
              <div className="space-y-2">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-200">
                  Changed Sections ({changedFields.length} field{changedFields.length === 1 ? '' : 's'})
                </div>
                {changedFields.length === 0 && (canonicalComparison.counts?.differs || 0) === 0 ? (
                  <div
                    className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 flex items-start gap-2"
                    data-testid="sync-diff-already-in-sync"
                  >
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-semibold text-emerald-100">{canonicalInSyncCopy.headline}</div>
                      <div className="text-[11px] text-emerald-200/90">
                        {canonicalInSyncCopy.detail}
                        {reconcileRunId ? ' Use "Already in sync - Mark synced" below to clear this stale reconcile row.' : ''}
                      </div>
                      {(canonicalComparison.in_sync_fields || []).length > 0 && (
                        <div className="text-[11px] text-emerald-200/80 font-mono break-words">
                          Compared and matching: {(canonicalComparison.in_sync_fields || []).join(', ')}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (() => {
                  const groupedBySection = new Map();
                  for (const f of changedFields) {
                    const secKey = mapReconcileFieldToSection(f.field) || 'condition';
                    if (!groupedBySection.has(secKey)) groupedBySection.set(secKey, []);
                    groupedBySection.get(secKey).push(f);
                  }
                  const activeSections = LISTING_SECTIONS.filter(s => groupedBySection.has(s.key));
                  const effectiveOpen = openSections.size > 0
                    ? openSections
                    : new Set(initialSection ? [initialSection] : activeSections.map(s => s.key));

                  return (
                    <ListingSectionBoard
                      mode="reconcile"
                      sections={activeSections}
                      openSections={effectiveOpen}
                      onToggleSection={toggleSectionOpen}
                      renderSectionProps={(section) => {
                        const secFields = groupedBySection.get(section.key) || [];
                        const firstField = secFields[0];
                        const isCond = section.key === 'condition';
                        const hasConflict = secFields.some(f => f.conflict);
                        const secStatus = hasConflict
                          ? 'differs'
                          : (canonicalComparison.field_status?.[firstField?.field] || firstField?.sync_status || (isPull ? 'ebay_newer' : 'outpost_newer'));
                        const formatVal = (f, raw) => isCond && f.field === 'condition'
                          ? formatConditionDisplay(raw)
                          : formatSummaryValue(raw);
                        const summaryText = firstField
                          ? `Outpost: "${formatVal(firstField, firstField.outpost_value)}" vs eBay: "${formatVal(firstField, firstField.ebay_value)}"`
                          : '';
                        const finalValFor = (f) => Object.prototype.hasOwnProperty.call(finalDrafts, f.field)
                          ? finalDrafts[f.field]
                          : (isPull ? (f.ebay_value ?? '') : (f.outpost_value ?? ''));

                        return {
                          status: secStatus,
                          summaryText,
                          outpostContent: (
                            <div className="space-y-1.5">
                              {secFields.map(f => (
                                <div key={`o-${f.field}`}>
                                  <div className="text-[10px] font-semibold text-slate-400">{f.label}</div>
                                  <div className="font-mono text-[11px] text-slate-100 break-words">
                                    {formatVal(f, f.outpost_value)}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ),
                          ebayContent: (
                            <div className="space-y-1.5">
                              {secFields.map(f => (
                                <div key={`e-${f.field}`}>
                                  <div className="text-[10px] font-semibold text-cyan-300/80">{f.label}</div>
                                  <div className="font-mono text-[11px] text-cyan-100 break-words">
                                    {formatVal(f, f.ebay_value)}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ),
                          finalContent: (
                            <div className="space-y-2">
                              {secFields.map(f => {
                                const checked = selectedFields.includes(f.field);
                                const canDismissField = Boolean(reconcileRunId) && ['title', 'subtitle', 'description', 'condition_description', 'aspects', 'category_id', 'condition', 'current_list_price', 'quantity', 'image_urls', 'listing_status', 'cert_number', 'authenticator'].includes(f.field);
                                const val = finalValFor(f);
                                const isScalar = typeof val !== 'object' && f.field !== 'description' && f.field !== 'aspects' && f.field !== 'image_urls';
                                return (
                                  <div key={`f-${f.field}`} className="space-y-1">
                                    <div className="flex items-center justify-between gap-2 flex-wrap">
                                      <label className="inline-flex items-center gap-1.5 font-semibold text-white cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          disabled={f.protected && isPull}
                                          onClick={(e) => e.stopPropagation()}
                                          onChange={() => toggleField(f.field)}
                                          className="rounded border-slate-500 bg-slate-900 text-amber-500 focus:ring-amber-400 cursor-pointer"
                                          aria-label={`Select ${f.label}`}
                                        />
                                        <span>{f.label}</span>
                                      </label>
                                      {canDismissField && (
                                        <button
                                          type="button"
                                          disabled={dismissingField === f.field}
                                          onClick={() => handleDismissField(f.field)}
                                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 cursor-pointer disabled:opacity-50"
                                        >
                                          {dismissingField === f.field ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <EyeOff className="w-2.5 h-2.5" />}
                                          <span>Dismiss</span>
                                        </button>
                                      )}
                                    </div>
                                    {isScalar ? (
                                      <input
                                        type="text"
                                        value={val == null ? '' : String(val)}
                                        onChange={e => setFinalDrafts(prev => ({ ...prev, [f.field]: e.target.value }))}
                                        className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[11px] font-mono text-white"
                                      />
                                    ) : (
                                      <div className="text-[11px] text-slate-300 font-mono">
                                        {formatSummaryValue(val)}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ),
                          onUseOutpost: () => {
                            const next = { ...finalDrafts };
                            for (const f of secFields) next[f.field] = f.outpost_value ?? '';
                            setFinalDrafts(next);
                          },
                          onUseEbay: () => {
                            const next = { ...finalDrafts };
                            for (const f of secFields) next[f.field] = f.ebay_value ?? '';
                            setFinalDrafts(next);
                          },
                          onPullSection: () => { void handleSectionPull(section, secFields); },
                          onPushSection: () => { void handleSectionPushPreview(section, secFields); },
                          pullDisabled: applying || refreshingPreview || Boolean(sectionBusyKey) || secFields.every(f => !section.pullFields.includes(f.field)),
                          pushDisabled: applying || refreshingPreview || Boolean(sectionBusyKey) || secFields.every(f => !section.pushFields.includes(f.field)),
                          pullBusy: sectionBusyKey === `pull:${section.key}`,
                          pushBusy: sectionBusyKey === `push:${section.key}`,
                          children: (
                            <div className="space-y-2">
                              {secFields.map(f => (
                                <React.Fragment key={`dv-${f.field}`}>
                                  {(f.field === 'description' || f.field === 'image_urls' || f.field === 'aspects') && (
                                    <DiffFieldView
                                      field={f.field}
                                      outpostValue={f.outpost_value}
                                      ebayValue={f.ebay_value}
                                      omittedByEbayApi={Boolean(f.omitted_by_ebay_api)}
                                      ebayDisplayLabel={f.ebay_display_label || null}
                                      direction={activeDirection}
                                      synthesizedAspects={preview?.synthesized_aspects || []}
                                      onFixCover={handleFixCover}
                                      coverSelected={selectedFields.includes('image_urls')}
                                    />
                                  )}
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
                                </React.Fragment>
                              ))}
                            </div>
                          )
                        };
                      }}
                    />
                  );
                })()}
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

              {/* Not compared fields (canonical model): never counted as In sync */}
              {notComparedFields.length > 0 && (
                <div
                  className="border border-slate-800 rounded-xl overflow-hidden"
                  data-testid="sync-diff-not-compared"
                >
                  <div className="px-3 py-2 bg-slate-950/60 text-slate-200 text-[11px] font-semibold flex items-center justify-between gap-2">
                    <span>Not compared ({notComparedFields.length})</span>
                    <span className="text-[10px] font-normal text-slate-400">Not counted in Already in sync</span>
                  </div>
                  <div className="p-3 space-y-1.5 bg-slate-950/30">
                    {notComparedFields.map(nf => (
                      <div key={`nc-${nf.field}`} className="text-[11px] text-slate-300">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-white">{nf.label}</span>
                          <span className="text-[10px] font-mono text-slate-400">
                            {nf.excluded_from_diff ? 'excluded from diff' : 'no live value'}
                          </span>
                        </div>
                        <div className="text-[10.5px] text-slate-400 break-words">{nf.reason}</div>
                      </div>
                    ))}
                  </div>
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
                                  omittedByEbayApi={Boolean(f.omitted_by_ebay_api)}
                                  ebayDisplayLabel={f.ebay_display_label || null}
                                  direction={activeDirection}
                                  synthesizedAspects={preview?.synthesized_aspects || []}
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
                <span>{`Already in sync on ${canonicalComparison.counts?.in_sync || 0} compared field(s)`}</span>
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
