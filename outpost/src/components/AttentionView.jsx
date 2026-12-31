import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle, AlertCircle, Info, CheckCircle2, RefreshCw, Loader2,
  ChevronDown, ChevronRight, Clock, RotateCcw, EyeOff, ExternalLink,
  GitCompare, Layers, X, ShieldAlert, Package, Wrench
} from 'lucide-react';
import {
  apiFetch,
  getAttention,
  runAttentionDetection,
  dismissAttentionItem,
  snoozeAttentionItem,
  reopenAttentionItem,
  refreshBatchComps,
  verifyPhotosBatch,
  previewMigrateEbayListing,
  executeMigrateEbayListing,
  previewFeeReconciliation,
  applyFeeReconciliation,
  updateSale
} from '../utils/auctionApi';
import { formatEasternDateTime } from '../utils/dateFormat';
import { fmtCurrency } from '../utils/formulaPreview';
import { resolveSingleSuggestedPrice } from '../utils/listingPrice';
import { formatEvidenceEntries, getEbayItemUrl, resolveAttentionOpenTarget, resolveActionableCardMeta, runCompRefreshFlow, buildFeesDeepLink } from '../utils/attentionHelpers';
import { useInventory } from '../context/InventoryContext';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';
import { SyncDiffModal } from './sync/SyncDiffModal';
import { ReviewPriceChangeModal } from './comps/ReviewPriceChangeModal';
import { FixUnmatchedOrderModal } from './attention/FixUnmatchedOrderModal';
import { FeeDiscrepancyFixPanel } from './attention/FeeDiscrepancyFixPanel';
import { ListedCountsBadge } from './ui/ListedCountsBadge';
import { getAttentionSeverityCopy, formatStructuredModalError, ADOPT_LISTING_COPY } from '../utils/plainEnglishCopy';
import { buildConflictGuidance } from '../utils/listingSections';

const STATUS_OPTIONS = [
  { id: 'open', label: 'Open' },
  { id: 'snoozed', label: 'Snoozed' },
  { id: 'dismissed', label: 'Dismissed' },
  { id: 'resolved', label: 'Resolved' }
];

const SEVERITY_OPTIONS = [
  { id: 'all', label: 'All Severities' },
  { id: 'critical', label: 'Critical' },
  { id: 'warning', label: 'Warning' },
  { id: 'actionable', label: 'Actionable' },
  { id: 'info', label: 'Store Reports (Info)' }
];

const SEVERITY_STYLES = {
  critical: {
    badge: 'bg-red-500/15 text-red-200 border-red-500/40',
    border: 'border-red-500/30',
    icon: ShieldAlert,
    iconCls: 'text-red-400'
  },
  warning: {
    badge: 'bg-amber-500/15 text-amber-200 border-amber-500/40',
    border: 'border-amber-500/30',
    icon: AlertTriangle,
    iconCls: 'text-amber-400'
  },
  actionable: {
    badge: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/40',
    border: 'border-cyan-500/30',
    icon: Wrench,
    iconCls: 'text-cyan-400'
  },
  info: {
    badge: 'bg-slate-800 text-slate-200 border-slate-700',
    border: 'border-slate-700/80',
    icon: Info,
    iconCls: 'text-slate-400'
  }
};

function readInitialFilterParams() {
  if (typeof window === 'undefined') return { status: 'open', severity: 'all', rule: '', item_id: '' };
  const p = new URLSearchParams(window.location.search);
  return {
    status: p.get('status') || 'open',
    severity: p.get('severity') || 'all',
    rule: p.get('rule') || '',
    item_id: p.get('item_id') || ''
  };
}

function AttentionItemThumbnail({ src, alt, size = 'sm' }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  const sizeCls = size === 'md' ? 'w-10 h-10' : 'w-8 h-8';
  const iconCls = size === 'md' ? 'w-4 h-4' : 'w-3.5 h-3.5';
  if (!src || failed) {
    return (
      <div className={`${sizeCls} rounded object-cover border border-slate-700 bg-slate-900/90 flex items-center justify-center shrink-0`}>
        <Package className={`${iconCls} text-slate-500`} />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt || 'Item thumbnail'}
      loading="lazy"
      onError={() => setFailed(true)}
      className={`${sizeCls} rounded object-cover border border-slate-700 bg-slate-900/90 shrink-0`}
    />
  );
}

function AttentionSkuLink({ sku, fallbackId, ebayListingId, className = '' }) {
  const label = sku || fallbackId || '';
  if (!label) return null;
  const url = getEbayItemUrl(ebayListingId);
  if (!url) {
    return (
      <span className={`font-mono font-bold text-amber-300 whitespace-nowrap ${className}`}>
        {label}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open eBay listing #${String(ebayListingId).trim()}`}
      className={`font-mono font-bold text-amber-300 hover:text-amber-200 hover:underline inline-flex items-center gap-0.5 whitespace-nowrap ${className}`}
    >
      <span>{label}</span>
      <ExternalLink className="w-2.5 h-2.5 opacity-75 shrink-0" />
    </a>
  );
}

export function AttentionView({ onNavigate }) {
  const initial = readInitialFilterParams();
  const [statusFilter, setStatusFilter] = useState(initial.status);
  const [severityFilter, setSeverityFilter] = useState(initial.severity);
  const [ruleFilter, setRuleFilter] = useState(initial.rule);
  const [itemIdFilter, setItemIdFilter] = useState(initial.item_id);

  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState({ open_total: 0, critical: 0, warning: 0, actionable: 0, info: 0, store_reports_count: 0, snoozed: 0, dismissed: 0, resolved: 0, by_rule: {} });
  const [listedCounts, setListedCounts] = useState(null);
  const [latestRun, setLatestRun] = useState(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState(null);
  const [expandedIds, setExpandedIds] = useState({});
  const [reconcileTarget, setReconcileTarget] = useState(null);
  const [conflictResolveTarget, setConflictResolveTarget] = useState(null);
  const [reviewPriceTarget, setReviewPriceTarget] = useState(null);
  const [refreshingComps, setRefreshingComps] = useState(false);
  const [compRefreshFeedback, setCompRefreshFeedback] = useState(null);
  const [checkingPhotosBatch, setCheckingPhotosBatch] = useState(false);

  // Dismiss modal state (with Escape close and focus return)
  const [dismissTarget, setDismissTarget] = useState(null);
  const [dismissReason, setDismissReason] = useState('');
  const [dismissSubmitting, setDismissSubmitting] = useState(false);
  const [dismissError, setDismissError] = useState('');
  const dismissTriggerRef = useRef(null);
  const dismissInputRef = useRef(null);
  const fetchReqIdRef = useRef(0);

  // Preview-first Inventory API migration modal state (Escape close + focus return)
  const [migrateTarget, setMigrateTarget] = useState(null);
  const [migratePreview, setMigratePreview] = useState(null);
  const [migrateLoading, setMigrateLoading] = useState(false);
  const [migrateExecuting, setMigrateExecuting] = useState(false);
  const [migrateError, setMigrateError] = useState(null);
  const migrateTriggerRef = useRef(null);
  const migrateCancelBtnRef = useRef(null);

  // Direct "Record / Link Sale" fix modal state for unmatched_ebay_order
  const [fixOrderTarget, setFixOrderTarget] = useState(null);
  const fixOrderTriggerRef = useRef(null);

  // Inline "Fix now" state for sale_fee_discrepancy cards keyed by attention item id
  const [feeFixMap, setFeeFixMap] = useState({});
  const feeFixApplyingRef = useRef(new Set());

  const handleOpenFeeFix = async (attItem) => {
    const saleId = attItem?.evidence?.sale_id;
    if (!attItem?.id || !saleId) return;
    setFeeFixMap(prev => ({
      ...prev,
      [attItem.id]: { loading: true, preview: null, error: '', applying: false, savingLabel: false }
    }));
    try {
      const res = await previewFeeReconciliation({ sale_ids: [saleId], refresh_finances: true });
      setFeeFixMap(prev => ({
        ...prev,
        [attItem.id]: { loading: false, preview: res, error: '', applying: false, savingLabel: false }
      }));
    } catch (e) {
      setFeeFixMap(prev => ({
        ...prev,
        [attItem.id]: { loading: false, preview: null, error: e?.message || 'Could not check eBay Finances right now.', applying: false, savingLabel: false }
      }));
    }
  };

  const handleCloseFeeFix = (attItemId) => {
    setFeeFixMap(prev => {
      const next = { ...prev };
      delete next[attItemId];
      return next;
    });
  };

  const handleApplyFeeFix = async (attItem, preview, candidate) => {
    if (!attItem?.id || !preview?.preview_token || !candidate?.sale_id) return;
    if (feeFixApplyingRef.current.has(attItem.id)) return;
    feeFixApplyingRef.current.add(attItem.id);
    setFeeFixMap(prev => ({
      ...prev,
      [attItem.id]: { ...(prev[attItem.id] || {}), applying: true, error: '' }
    }));
    try {
      const idemKey = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? `feefix_${crypto.randomUUID()}`
        : `feefix_${Date.now()}_${candidate.sale_id}`;
      await applyFeeReconciliation({
        preview_token: preview.preview_token,
        selected_sale_ids: [candidate.sale_id],
        idempotency_key: idemKey
      });
      setBanner({
        type: 'success',
        message: 'Applied verified eBay amounts to your local sale record. Zero eBay writes.'
      });
      handleCloseFeeFix(attItem.id);
      await loadQueue();
    } catch (e) {
      setFeeFixMap(prev => ({
        ...prev,
        [attItem.id]: { ...(prev[attItem.id] || {}), applying: false, error: e?.message || 'Failed to apply eBay amounts.' }
      }));
    } finally {
      feeFixApplyingRef.current.delete(attItem.id);
    }
  };

  const handleSaveManualLabelFix = async (attItem, cost, reason) => {
    const saleId = attItem?.evidence?.sale_id;
    if (!attItem?.id || !saleId) return;
    setFeeFixMap(prev => ({
      ...prev,
      [attItem.id]: { ...(prev[attItem.id] || {}), savingLabel: true, error: '' }
    }));
    try {
      await updateSale(saleId, {
        actual_shipping_cost: cost,
        label_resolution: 'manual_cost',
        label_resolution_reason: reason
      });
      setBanner({
        type: 'success',
        message: `Saved shipping label cost (${fmtCurrency(cost)}) with audit reason.`
      });
      handleCloseFeeFix(attItem.id);
      await loadQueue();
    } catch (e) {
      setFeeFixMap(prev => ({
        ...prev,
        [attItem.id]: { ...(prev[attItem.id] || {}), savingLabel: false, error: e?.message || 'Failed to save label cost.' }
      }));
    }
  };

  const handleSaveNoLabelFix = async (attItem, reason) => {
    const saleId = attItem?.evidence?.sale_id;
    if (!attItem?.id || !saleId) return;
    setFeeFixMap(prev => ({
      ...prev,
      [attItem.id]: { ...(prev[attItem.id] || {}), savingLabel: true, error: '' }
    }));
    try {
      await updateSale(saleId, {
        actual_shipping_cost: 0,
        label_resolution: 'no_label_bought',
        label_resolution_reason: reason
      });
      setBanner({
        type: 'success',
        message: 'Recorded no shipping label bought with audit reason.'
      });
      handleCloseFeeFix(attItem.id);
      await loadQueue();
    } catch (e) {
      setFeeFixMap(prev => ({
        ...prev,
        [attItem.id]: { ...(prev[attItem.id] || {}), savingLabel: false, error: e?.message || 'Failed to record no label bought.' }
      }));
    }
  };

  let inventoryCtx = null;
  try { inventoryCtx = useInventory(); } catch (_) {}
  const setSearch = inventoryCtx?.setSearch;
  const setStatusInvFilter = inventoryCtx?.setStatusFilter;
  const setPendingCommandAction = inventoryCtx?.setPendingCommandAction;
  const refreshAttentionSummary = inventoryCtx?.refreshAttentionSummary;
  const fetchInventoryItems = inventoryCtx?.fetchItems;

  const loadQueue = useCallback(async (overrides = {}) => {
    const reqId = ++fetchReqIdRef.current;
    const sf = overrides.status ?? statusFilter;
    const sev = overrides.severity ?? severityFilter;
    const rf = overrides.rule ?? ruleFilter;
    const iid = overrides.item_id ?? itemIdFilter;
    setLoading(true);
    setError('');
    try {
      const res = await getAttention({
        status: sf,
        severity: sev,
        ...(rf ? { rule: rf } : {}),
        ...(iid ? { item_id: iid } : {})
      });
      if (reqId === fetchReqIdRef.current) {
        setItems(res.items || []);
        if (res.counts) setCounts(res.counts);
        if (res.listed_counts) setListedCounts(res.listed_counts);
        setLatestRun(res.latest_run || null);
      }
      refreshAttentionSummary?.();
      return reqId === fetchReqIdRef.current ? res : null;
    } catch (e) {
      if (reqId === fetchReqIdRef.current) {
        setError(e?.message || 'Failed to load Attention Queue.');
      }
      return null;
    } finally {
      if (reqId === fetchReqIdRef.current) setLoading(false);
    }
  }, [statusFilter, severityFilter, ruleFilter, itemIdFilter, refreshAttentionSummary]);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  // Listen to URL changes for deep links inside the SPA
  useEffect(() => {
    const onPop = () => {
      const next = readInitialFilterParams();
      setStatusFilter(next.status);
      setSeverityFilter(next.severity);
      setRuleFilter(next.rule);
      setItemIdFilter(next.item_id);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Dismiss modal focus & Escape handling
  useEffect(() => {
    if (!dismissTarget) return;
    const t = setTimeout(() => dismissInputRef.current?.focus(), 20);
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDismissModal();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [dismissTarget]);

  const closeDismissModal = () => {
    setDismissTarget(null);
    setDismissReason('');
    setDismissError('');
    setTimeout(() => dismissTriggerRef.current?.focus?.(), 10);
  };

  useEffect(() => {
    if (!migrateTarget) return;
    const t = setTimeout(() => migrateCancelBtnRef.current?.focus?.(), 20);
    const onKey = (e) => {
      if (e.key === 'Escape' && !migrateExecuting) {
        e.preventDefault();
        closeMigrateModal();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [migrateTarget, migrateExecuting]);

  const closeMigrateModal = () => {
    if (migrateExecuting) return;
    setMigrateTarget(null);
    setMigratePreview(null);
    setMigrateError(null);
    setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
  };

  const openMigrateModal = async (attItem, triggerEl) => {
    migrateTriggerRef.current = triggerEl || null;
    setMigrateTarget(attItem);
    setMigratePreview(null);
    setMigrateError(null);
    setMigrateLoading(true);
    const ev = attItem?.evidence || {};
    const isLinkedDetachedOffer = Boolean(
      ev.ebay_offer_id &&
      (ev.managed_status === 'partial_detached' || ev.adoption_mode === 'hydrate_detached_offer' || ev.missing_fields?.includes?.('listing_description'))
    );
    try {
      const preview = isLinkedDetachedOffer
        ? await apiFetch(`/api/items/${encodeURIComponent(attItem.item_id)}/ebay/migrate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            timeoutMs: 30000,
            body: JSON.stringify({
              mode: 'preview',
              dry_run: true,
              hydrate_detached_offer: true,
              adopt_mode: 'hydrate_detached_offer'
            })
          })
        : await previewMigrateEbayListing(attItem.item_id);
      setMigratePreview(preview);
    } catch (e) {
      const errCode = e?.code || e?.data?.code || '';
      if (errCode === 'ALREADY_MIGRATED') {
        const d = e?.data || {};
        setMigratePreview({
          success: true,
          mode: 'preview',
          already_linked: true,
          no_action_needed: true,
          adoption_mode: 'hydrate_detached_offer',
          ebay_listing_id: d.ebay_listing_id || ev.ebay_listing_id || null,
          existing_offer_id: d.ebay_offer_id || ev.ebay_offer_id || null,
          sku: d.ebay_inventory_sku || ev.ebay_inventory_sku || ev.sku || null,
          unchanged_note: d.unchanged_note || `Outpost and live eBay listing #${d.ebay_listing_id || ev.ebay_listing_id || ''} were not changed.`,
          warnings: [ADOPT_LISTING_COPY.alreadyLinkedBody]
        });
      } else {
        setMigrateError(e);
      }
    } finally {
      setMigrateLoading(false);
    }
  };

  const handleConfirmMigrate = async () => {
    if (!migrateTarget?.item_id || !migratePreview?.preview_token) return;
    setMigrateExecuting(true);
    setMigrateError(null);
    try {
      const res = await executeMigrateEbayListing(migrateTarget.item_id, migratePreview.preview_token);
      setBanner({
        type: 'success',
        message: res?.message || `Migrated listing #${migratePreview.ebay_listing_id} to Inventory API.`
      });
      setMigrateTarget(null);
      setMigratePreview(null);
      setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
      await loadQueue();
    } catch (e) {
      setMigrateError(e);
    } finally {
      setMigrateExecuting(false);
    }
  };

  const openDismissModal = (item, triggerEl, defaultReason = '') => {
    dismissTriggerRef.current = triggerEl || null;
    setDismissReason(defaultReason);
    setDismissError('');
    setDismissTarget(item);
  };

  const handleConfirmDismiss = async (e) => {
    e.preventDefault();
    if (!dismissTarget) return;
    const reason = dismissReason.trim();
    if (reason.length < 3) {
      setDismissError('Please enter a reason (at least 3 characters).');
      return;
    }
    setDismissSubmitting(true);
    setDismissError('');
    try {
      await dismissAttentionItem(dismissTarget.id, reason);
      setBanner({ type: 'success', message: `Dismissed "${dismissTarget.rule_label}" (audited).` });
      closeDismissModal();
      await loadQueue();
    } catch (err) {
      setDismissError(err?.message || 'Dismiss failed.');
    } finally {
      setDismissSubmitting(false);
    }
  };

  const handleRunDetection = async () => {
    setRunning(true);
    setError('');
    setBanner(null);
    try {
      const res = await runAttentionDetection({ mode: 'full' });
      const r = res?.run;
      setBanner({
        type: (res?.errors || []).length > 0 ? 'warning' : 'success',
        message: `Detection complete: ${r?.rules_evaluated || 0} rules evaluated, ${r?.items_opened || 0} opened, ${r?.items_updated || 0} updated, ${r?.items_auto_resolved || 0} auto-resolved (${r?.subrequest_count ?? 0} subrequests).`
      });
      await loadQueue();
    } catch (e) {
      setError(e?.message || 'Detection run failed.');
    } finally {
      setRunning(false);
    }
  };

  const handleSnooze = async (item, days) => {
    setError('');
    try {
      const res = await snoozeAttentionItem(item.id, { days, reason: `Snoozed for ${days} days from Attention Queue` });
      setBanner({
        type: 'success',
        message: `Snoozed "${item.rule_label}" until ${formatEasternDateTime(res.snoozed_until)}.`
      });
      await loadQueue();
    } catch (e) {
      setError(e?.message || 'Snooze failed.');
    }
  };

  const handleReopen = async (item) => {
    setError('');
    try {
      await reopenAttentionItem(item.id, 'Reopened from Attention Queue');
      setBanner({ type: 'success', message: `Reopened "${item.rule_label}".` });
      await loadQueue();
    } catch (e) {
      setError(e?.message || 'Reopen failed.');
    }
  };

  const handleOpenItem = (itemId, sku) => {
    if (setStatusInvFilter) setStatusInvFilter('');
    if (setSearch) setSearch(sku || itemId || '');
    if (onNavigate) onNavigate('inventory');
  };

  const handleOpenItemInModal = (rule, itemId, sku, rowOrItem = null) => {
    if (setPendingCommandAction && itemId) {
      const target = resolveAttentionOpenTarget(rule, rowOrItem || {});
      setPendingCommandAction({
        type: 'open_item_tab',
        item_id: itemId,
        sku: sku || null,
        tab: target.tab,
        highlightDeductionCodes: target.highlightDeductionCodes,
        initialFixGuide: target.initialFixGuide
      });
      if (onNavigate) onNavigate('inventory');
      return;
    }
    handleOpenItem(itemId, sku);
  };

  const handleBulkEditDeepLink = (rows) => {
    const ids = (rows || []).map(r => r.item_id).filter(Boolean);
    if (setStatusInvFilter) setStatusInvFilter('Listed');
    if (setSearch) setSearch('');
    if (setPendingCommandAction && ids.length > 0) {
      setPendingCommandAction({ type: 'select_bulk_items', item_ids: ids });
    }
    if (onNavigate) onNavigate('inventory');
  };

  const toggleExpand = (id) => {
    setExpandedIds(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const clearFilters = () => {
    setStatusFilter('open');
    setSeverityFilter('all');
    setRuleFilter('');
    setItemIdFilter('');
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', '/outpost/attention');
    }
  };

  const ruleOptions = Array.from(new Set([
    ...Object.keys(counts.by_rule || {}),
    ...items.map(i => i.rule),
    ...(ruleFilter ? [ruleFilter] : [])
  ])).sort();

  const statusCountForTab = (tabId) => {
    if (tabId === 'open') return counts.open_total;
    if (tabId === 'snoozed') return counts.snoozed;
    if (tabId === 'dismissed') return counts.dismissed;
    if (tabId === 'resolved') return counts.resolved;
    return 0;
  };

  return (
    <div className="w-full flex-1 min-h-0 overflow-y-auto space-y-4 pb-8 pr-1">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 bg-slate-900/70 p-4 rounded-2xl border border-slate-800/80">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-black text-white flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 sm:w-6 sm:h-6 text-amber-400 flex-shrink-0" />
            <span>Attention Queue</span>
          </h1>
          <p className="text-xs text-slate-300 mt-1">
            Items needing your decision or action. Safe drift repairs automatically during sync with audit; standing reports live under Store reports on the Dashboard.
          </p>
          <p className="text-[11px] text-slate-400 mt-1 font-mono break-words">
            {latestRun
              ? `Last detection run: ${formatEasternDateTime(latestRun.completed_at || latestRun.started_at)} (${latestRun.trigger}, ${latestRun.subrequest_count ?? 0} subrequests)`
              : 'No detection run recorded yet.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            id="attention-run-now-btn"
            onClick={handleRunDetection}
            disabled={running}
            className="px-3.5 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 transition-all disabled:opacity-60 cursor-pointer"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            <span>{running ? 'Running detection...' : 'Run detection now'}</span>
          </button>
        </div>
      </div>

      {/* Canonical Listed Counts Parity Strip (shared with Dashboard & Reports) */}
      {(listedCounts || inventoryCtx?.listedCounts) && (
        <ListedCountsBadge listedCounts={listedCounts || inventoryCtx?.listedCounts} testId="attention-listed-counts" />
      )}

      {/* Summary Severity Pills */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
        <button
          type="button"
          onClick={() => { setStatusFilter('open'); setSeverityFilter('critical'); }}
          className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
            counts.critical > 0
              ? 'bg-red-500/10 border-red-500/40 text-red-200'
              : 'bg-slate-900/60 border-slate-800 text-slate-300'
          }`}
        >
          <div className="text-[10px] font-bold uppercase tracking-wider">Critical</div>
          <div className="text-xl font-black font-mono mt-0.5">{counts.critical}</div>
        </button>
        <button
          type="button"
          onClick={() => { setStatusFilter('open'); setSeverityFilter('warning'); }}
          className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
            counts.warning > 0
              ? 'bg-amber-500/10 border-amber-500/40 text-amber-200'
              : 'bg-slate-900/60 border-slate-800 text-slate-300'
          }`}
        >
          <div className="text-[10px] font-bold uppercase tracking-wider">Warning</div>
          <div className="text-xl font-black font-mono mt-0.5">{counts.warning}</div>
        </button>
        <button
          type="button"
          onClick={() => { setStatusFilter('open'); setSeverityFilter('actionable'); }}
          className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
            (counts.actionable || 0) > 0
              ? 'bg-cyan-500/10 border-cyan-500/40 text-cyan-200'
              : 'bg-slate-900/60 border-slate-800 text-slate-300'
          }`}
        >
          <div className="text-[10px] font-bold uppercase tracking-wider">Actionable</div>
          <div className="text-xl font-black font-mono mt-0.5">{counts.actionable ?? 0}</div>
        </button>
        <button
          type="button"
          onClick={() => onNavigate?.('dashboard')}
          className="p-3 rounded-xl border bg-slate-900/60 border-slate-800 hover:border-slate-600 text-slate-200 text-left transition-all cursor-pointer"
          title="Passive info reports with no owner action live on the Dashboard and do not count toward Attention."
        >
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-300">Store Reports</div>
          <div className="text-xl font-black font-mono mt-0.5">{counts.store_reports_count ?? 0}</div>
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 bg-slate-900/60 p-2.5 rounded-xl border border-slate-800/80">
        <div className="flex items-center gap-1 overflow-x-auto max-w-full">
          {STATUS_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setStatusFilter(opt.id)}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 cursor-pointer border transition-all ${
                statusFilter === opt.id
                  ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                  : 'bg-slate-950/60 text-slate-300 border-slate-800 hover:bg-slate-800/60'
              }`}
            >
              <span>{opt.label}</span>
              <span className="font-mono text-[10px] px-1 rounded bg-slate-800/90 text-slate-200">
                {statusCountForTab(opt.id)}
              </span>
            </button>
          ))}
        </div>

        <select
          aria-label="Filter by severity"
          value={severityFilter}
          onChange={e => setSeverityFilter(e.target.value)}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-amber-500"
        >
          {SEVERITY_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>

        <select
          aria-label="Filter by rule"
          value={ruleFilter}
          onChange={e => setRuleFilter(e.target.value)}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 outline-none focus:border-amber-500 max-w-full"
        >
          <option value="">All Rules</option>
          {ruleOptions.map(r => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>

        {(ruleFilter || itemIdFilter || severityFilter !== 'all' || statusFilter !== 'open') && (
          <button
            type="button"
            onClick={clearFilters}
            className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-amber-300 bg-amber-500/10 border border-amber-500/30 hover:bg-amber-500/20 cursor-pointer"
          >
            Reset Filters
          </button>
        )}
      </div>

      {banner && (
        <div
          role="status"
          className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
            banner.type === 'warning'
              ? 'bg-amber-500/10 border-amber-500/35 text-amber-100'
              : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-100'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span className="break-words">{banner.message}</span>
          </div>
          <button type="button" onClick={() => setBanner(null)} className="text-slate-300 hover:text-white" aria-label="Dismiss banner">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="p-3 rounded-xl border bg-red-950/40 border-red-500/40 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-400" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {/* Queue List */}
      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center p-12 text-slate-300 text-xs gap-2">
          <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
          <span>Loading Attention Queue...</span>
        </div>
      ) : items.length === 0 ? (
        <div className="p-8 rounded-2xl bg-slate-900/50 border border-slate-800 text-center space-y-1.5">
          <p className="text-sm font-semibold text-slate-200">
            No {statusFilter === 'open' ? 'open ' : `${statusFilter} `}attention items match these filters.
          </p>
          <p className="text-xs text-slate-400">
            {latestRun
              ? `Last detection run: ${formatEasternDateTime(latestRun.completed_at || latestRun.started_at)}.`
              : 'Run detection to populate pipeline and inventory checks.'}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map(item => {
            const tierKey = item.tier || item.severity;
            const st = SEVERITY_STYLES[tierKey] || SEVERITY_STYLES.info;
            const SevIcon = st.icon;
            const ev = item.evidence || {};
            const isGrouped = Boolean(ev.grouped && Array.isArray(ev.items));
            const isFuzzy = Boolean(ev.candidate_only && Array.isArray(ev.pair));
            const isSingleItem = Boolean(item.item_id && !isGrouped && !isFuzzy);
            const isExpanded = Boolean(expandedIds[item.id]);
            const evidenceEntries = formatEvidenceEntries(ev, { skipHeaderDuplicates: isSingleItem });
            const singleItemSku = ev.sku || item.sku;
            const singleItemName = ev.item_name || item.item_name;
            const singleItemListingId = ev.ebay_listing_id || item.ebay_listing_id;
            const actionMeta = resolveActionableCardMeta(item);
            const isActionableTier = tierKey === 'actionable';

            return (
              <div
                key={item.id}
                data-attention-rule={item.rule}
                className={`p-2.5 sm:p-3 rounded-xl bg-slate-900/75 border ${st.border} space-y-1.5 min-w-0`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
                  <div className="flex items-start gap-2 min-w-[220px] flex-1 max-w-full">
                    {isSingleItem ? (
                      <AttentionItemThumbnail
                        src={ev.image_url || item.image_url || null}
                        alt={singleItemName || singleItemSku || 'Item'}
                        size="md"
                      />
                    ) : (
                      <SevIcon className={`w-4 h-4 mt-0.5 shrink-0 ${st.iconCls}`} />
                    )}
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span className={`px-1.5 py-0 rounded border text-[9.5px] font-bold uppercase leading-4 ${st.badge}`}>
                          {getAttentionSeverityCopy(tierKey).badge}
                        </span>
                        <span className="px-1.5 py-0 rounded bg-slate-800 border border-slate-700 text-[9.5px] font-semibold text-slate-200 leading-4">
                          {item.rule_label}
                        </span>
                        {isFuzzy && (
                          <span className="px-1.5 py-0 rounded bg-amber-500/15 border border-amber-500/35 text-[9.5px] font-bold text-amber-200 leading-4">
                            Candidate only (never auto-merged)
                          </span>
                        )}
                        <span className="text-[10px] font-mono text-slate-400">
                          Seen {item.occurrence_count}x
                        </span>
                        <span className="text-[10px] text-slate-400">
                          First: {formatEasternDateTime(item.first_seen_at)} | Last: {formatEasternDateTime(item.last_seen_at)}
                        </span>
                        {item.status === 'snoozed' && item.snoozed_until && (
                          <span className="text-[10px] text-amber-200 inline-flex items-center gap-1">
                            <Clock className="w-2.5 h-2.5" /> Wakes: {formatEasternDateTime(item.snoozed_until)}
                          </span>
                        )}
                      </div>
                      <h3 className="text-[13px] font-bold text-white leading-snug break-words">{item.title}</h3>
                      {isSingleItem && (singleItemSku || singleItemName) && (
                        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] min-w-0">
                          <AttentionSkuLink
                            sku={singleItemSku}
                            ebayListingId={singleItemListingId}
                          />
                          {singleItemName && (
                            <span className="text-slate-300 font-medium break-words">
                              {singleItemName}
                            </span>
                          )}
                        </div>
                      )}
                      {(ev.summary || actionMeta.reason || item.rule === 'unmatched_ebay_order') && (
                        <p className="text-[11px] text-slate-300 leading-snug break-words">
                          {ev.summary || actionMeta.reason || 'eBay shows this order was paid, but no matching sale is recorded in your Outpost Sales Log yet.'}
                        </p>
                      )}
                      {isActionableTier && (actionMeta.currentValue || actionMeta.targetValue) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] font-mono">
                          <span className="px-1.5 py-0.5 rounded bg-slate-950/70 border border-slate-800 text-slate-200">
                            Current: <strong className="text-white">{actionMeta.currentValue || '--'}</strong>
                          </span>
                          <span className="text-slate-500">vs</span>
                          <span className="px-1.5 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/30 text-cyan-200">
                            Target: <strong className="text-cyan-100">{actionMeta.targetValue || '--'}</strong>
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex flex-wrap items-center gap-1 shrink-0 max-w-full">
                    {isSingleItem && (
                      <button
                        type="button"
                        onClick={() => handleOpenItemInModal(item.rule, item.item_id, item.sku, ev)}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" /> Open Item
                      </button>
                    )}
                    {ev?.fb_listing_url && (
                      <a
                        href={ev.fb_listing_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-sky-500/15 hover:bg-sky-500/25 text-sky-200 border border-sky-500/35 flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" /> Open FB Post
                      </a>
                    )}
                    {ev?.ebay_url && item.rule === 'cross_list_double_sell_ebay_active' && (
                      <a
                        href={ev.ebay_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/35 flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" /> Review eBay Listing
                      </a>
                    )}
                    {ev?.deep_link?.type === 'review_price_change' && !ev.reprice_locked && ev.suggested_price > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const resolvedSuggested = resolveSingleSuggestedPrice({
                            compsRecommended: ev.deep_link.suggested_price ?? ev.suggested_price,
                            storedSuggestedPrice: ev.suggested_price,
                            activeCount: ev.valid_count ?? ev.active_count,
                            soldCount: ev.sold_count,
                            landedMedian: ev.landed_median ?? ev.median_landed
                          });
                          setReviewPriceTarget({
                            item_id: ev.deep_link.item_id || item.item_id,
                            sku: ev.sku || item.sku,
                            item_name: ev.item_name || item.title,
                            suggested_price: resolvedSuggested.price > 0 ? resolvedSuggested.price : ev.deep_link.suggested_price
                          });
                        }}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3 h-3" /> Review price change
                      </button>
                    )}
                    {(item.rule === 'photo_url_broken' || item.rule === 'photo_ebay_parity_drift') && (
                      <button
                        type="button"
                        disabled={checkingPhotosBatch}
                        onClick={async () => {
                          setCheckingPhotosBatch(true);
                          setError('');
                          try {
                            const res = await verifyPhotosBatch({ primary_only: true });
                            setBanner({
                              type: 'success',
                              message: `Checked photo health on ${res?.checked ?? 0} item(s) (${res?.broken_found ?? 0} broken, ${res?.subrequest_count ?? 0} subrequests).`
                            });
                            await loadQueue();
                          } catch (e) {
                            setError(e?.message || 'Batch photo health check failed.');
                          } finally {
                            setCheckingPhotosBatch(false);
                          }
                        }}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                      >
                        {checkingPhotosBatch ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                        Check Photo Health (Max 10)
                      </button>
                    )}
                    {item.rule === 'listed_without_ebay_id' && (ev.adopt_eligible || ev.migrate_eligible) && item.item_id && (
                      <button
                        type="button"
                        onClick={(e) => openMigrateModal(item, e.currentTarget)}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" /> {ADOPT_LISTING_COPY.ctaLabel}
                      </button>
                    )}
                    {item.rule === 'comp_snapshot_stale' && (
                      <button
                        type="button"
                        disabled={refreshingComps}
                        onClick={() => runCompRefreshFlow({
                          refreshBatchComps,
                          runAttentionDetection,
                          loadQueue,
                          setRefreshing: setRefreshingComps,
                          setBanner,
                          setError,
                          setFeedback: setCompRefreshFeedback
                        })}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                      >
                        {refreshingComps ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                        <span>{refreshingComps ? 'Refreshing comps...' : 'Refresh market comps'}</span>
                      </button>
                    )}
                    {ev.source === 'reconcile' && (
                      <button
                        type="button"
                        onClick={() => setReconcileTarget({
                          runId: ev.run_id || ev.last_run_id || null,
                          itemId: item.item_id || null,
                          rule: item.rule
                        })}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <GitCompare className="w-3 h-3" /> Review Diff
                      </button>
                    )}
                    {item.superseded_info?.superseded && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                        Superseded by {item.superseded_info.latest_run_id}
                        {item.superseded_info.conflicts_resolved ? ' (resolved)' : ''}
                      </span>
                    )}
                    {item.rule === 'unmatched_ebay_order' && item.status === 'open' && (
                      <button
                        type="button"
                        onClick={(e) => {
                          fixOrderTriggerRef.current = e.currentTarget;
                          setFixOrderTarget(item);
                        }}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> Fix: Record / Link Sale
                      </button>
                    )}
                    {item.rule === 'sale_fee_discrepancy' && item.status === 'open' && ev.sale_id && (
                      <button
                        type="button"
                        onClick={() => handleOpenFeeFix(item)}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> Fix now
                      </button>
                    )}
                    {item.rule === 'status_mismatch_sold_active' && item.status === 'open' && item.item_id && (
                      <button
                        type="button"
                        onClick={() => handleOpenItemInModal(item.rule, item.item_id, item.sku, ev)}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> Fix now
                      </button>
                    )}
                    {isActionableTier && item.rule === 'listed_photos_under_4' && item.status === 'open' && isSingleItem && (
                      <button
                        type="button"
                        onClick={() => handleOpenItemInModal(item.rule, item.item_id, singleItemSku, ev)}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> {actionMeta.fixLabel}
                      </button>
                    )}
                    {isActionableTier && (item.rule === 'aging_listed_90d' || item.rule === 'aging_listed_180d' || item.rule === 'price_above_market' || item.rule === 'price_below_market') && item.status === 'open' && isSingleItem && !(ev?.deep_link?.type === 'review_price_change' && !ev.reprice_locked && ev.suggested_price > 0) && (
                      <button
                        type="button"
                        onClick={() => handleOpenItemInModal(item.rule, item.item_id, singleItemSku, ev)}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> {actionMeta.fixLabel}
                      </button>
                    )}
                    {isActionableTier && item.rule === 'listing_specifics_incomplete' && item.status === 'open' && isSingleItem && (
                      <button
                        type="button"
                        onClick={() => handleOpenItemInModal(item.rule, item.item_id, singleItemSku, ev)}
                        className="px-2.5 py-1 rounded-md text-[11px] leading-tight font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer shadow-sm"
                      >
                        <Wrench className="w-3 h-3" /> {actionMeta.fixLabel}
                      </button>
                    )}
                    {ev.tab && ['shipping', 'returns', 'fees', 'offers'].includes(ev.tab) && (
                      <button
                        type="button"
                        onClick={() => onNavigate?.(ev.tab === 'fees' ? buildFeesDeepLink(ev.sale_id) : `sales?tab=${ev.tab}`)}
                        className={`px-2 py-1 rounded-md text-[11px] leading-tight font-semibold flex items-center gap-1 cursor-pointer border ${
                          item.rule === 'unmatched_ebay_order' || item.rule === 'sale_fee_discrepancy'
                            ? 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                            : 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-500/35'
                        }`}
                      >
                        <ExternalLink className="w-3 h-3" /> Open {ev.tab === 'shipping' ? 'Shipping' : ev.tab === 'returns' ? 'Returns' : ev.tab === 'fees' ? 'Fees & Payouts' : 'Offers'}
                      </button>
                    )}
                    {isGrouped && ev.bulk_edit_supported && (
                      <button
                        type="button"
                        onClick={() => handleBulkEditDeepLink(ev.items)}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <Layers className="w-3 h-3" /> Bulk Edit
                      </button>
                    )}
                    {item.status === 'open' && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => openDismissModal(item, e.currentTarget)}
                          className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 cursor-pointer"
                        >
                          <EyeOff className="w-3 h-3" /> Dismiss
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSnooze(item, 7)}
                          className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-700 cursor-pointer"
                        >
                          Snooze 7d
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSnooze(item, 30)}
                          className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-700 cursor-pointer"
                        >
                          Snooze 30d
                        </button>
                      </>
                    )}
                    {(item.status === 'snoozed' || item.status === 'dismissed') && (
                      <button
                        type="button"
                        onClick={() => handleReopen(item)}
                        className="px-2 py-1 rounded-md text-[11px] leading-tight font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" /> Reopen
                      </button>
                    )}
                  </div>
                </div>

                {item.rule === 'comp_snapshot_stale' && compRefreshFeedback && (
                  <div
                    role={compRefreshFeedback.type === 'error' ? 'alert' : 'status'}
                    className={`px-2.5 py-1.5 rounded-md border text-[11px] flex items-center justify-between gap-2 ${
                      compRefreshFeedback.type === 'error'
                        ? 'bg-red-950/40 border-red-500/40 text-red-200'
                        : compRefreshFeedback.type === 'warning'
                          ? 'bg-amber-500/10 border-amber-500/35 text-amber-100'
                          : compRefreshFeedback.type === 'progress'
                            ? 'bg-slate-950/70 border-slate-700 text-slate-200'
                            : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-100'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
                      {compRefreshFeedback.type === 'progress' && <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />}
                      {compRefreshFeedback.type === 'success' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                      {compRefreshFeedback.type === 'warning' && <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                      {compRefreshFeedback.type === 'error' && <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />}
                      <span>{compRefreshFeedback.message}</span>
                    </span>
                    {compRefreshFeedback.type !== 'progress' && (
                      <button
                        type="button"
                        onClick={() => setCompRefreshFeedback(null)}
                        aria-label="Dismiss comp refresh status"
                        className="text-slate-300 hover:text-white shrink-0 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}

                {/* Compact Inline Evidence Chips */}
                {item.rule === 'sale_fee_discrepancy' && feeFixMap[item.id] && (
                  <FeeDiscrepancyFixPanel
                    item={item}
                    state={feeFixMap[item.id]}
                    onApplyEbay={handleApplyFeeFix}
                    onSaveManualLabel={handleSaveManualLabelFix}
                    onSaveNoLabel={handleSaveNoLabelFix}
                    onClose={() => handleCloseFeeFix(item.id)}
                  />
                )}
                {/* Structured Per-Conflict Details (Reconcile critical cards) */}
                {Array.isArray(ev.conflict_details) && ev.conflict_details.length > 0 && (
                  <div className="space-y-1.5 rounded-lg bg-slate-950/70 border border-red-500/25 p-2">
                    {ev.conflict_details.map((cd, idx) => {
                      const guidance = buildConflictGuidance({
                        field: cd.field,
                        localValue: cd.local_value,
                        ebayValue: cd.ebay_value,
                        sku: cd.sku,
                        itemName: cd.item_name
                      });
                      return (
                        <div
                          key={`${cd.item_id || cd.sku || 'c'}-${cd.field || idx}-${idx}`}
                          className="flex flex-wrap items-start justify-between gap-2 text-[11px] border-b last:border-b-0 border-slate-800/80 pb-1.5 last:pb-0"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <AttentionSkuLink
                                sku={cd.sku}
                                fallbackId={cd.item_id}
                                ebayListingId={cd.ebay_listing_id}
                              />
                              {cd.item_name && (
                                <span className="text-slate-200 font-medium break-words">{cd.item_name}</span>
                              )}
                            </div>
                            <div className="text-slate-200 text-[10.5px] break-words">
                              {guidance.consequence}
                            </div>
                            <div className="text-[10.5px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded px-2 py-1 break-words">
                              {guidance.recommendation}
                            </div>
                          </div>
                          <div className="flex flex-col items-end gap-1 shrink-0">
                            {cd.item_id && (
                              <button
                                type="button"
                                data-testid={`attention-fix-conflict-${cd.sku || cd.item_id}`}
                                onClick={() => setConflictResolveTarget({
                                  item: {
                                    id: cd.item_id,
                                    sku: cd.sku,
                                    item_name: cd.item_name,
                                    ebay_listing_id: cd.ebay_listing_id
                                  },
                                  initialSection: guidance.sectionKey,
                                  conflictGuidance: guidance,
                                  reconcileRunId: ev.run_id || ev.last_run_id || null
                                })}
                                className="px-2.5 py-1 rounded-md text-[10.5px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer"
                              >
                                <Wrench className="w-3 h-3" /> Fix now
                              </button>
                            )}
                            {cd.item_id && (
                              <button
                                type="button"
                                onClick={() => handleOpenItemInModal(item.rule, cd.item_id, cd.sku, cd)}
                                className="text-[10px] text-cyan-300 hover:text-cyan-200 underline cursor-pointer"
                              >
                                Open in Listing tab
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {evidenceEntries.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {evidenceEntries.map(entry => (
                      <span
                        key={entry.key}
                        className="inline-flex items-baseline gap-1 px-1.5 py-0.5 rounded bg-slate-950/60 border border-slate-800/80 text-[10.5px] max-w-full"
                      >
                        <span className="text-slate-400 uppercase text-[9.5px] font-semibold shrink-0">{entry.label}:</span>
                        <span className="text-slate-100 font-mono break-all sm:break-words">{entry.value}</span>
                      </span>
                    ))}
                  </div>
                )}

                {ev.safeguard && (
                  <p className="text-[10.5px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-md px-2 py-1 leading-snug">
                    {ev.safeguard}
                  </p>
                )}

                {item.status === 'dismissed' && item.dismissed_reason && (
                  <div className="px-2 py-1.5 rounded-md bg-slate-950/70 border border-slate-700 text-[11px] text-slate-200">
                    <strong>Dismissed ({item.dismissed_by || 'unknown'}):</strong> {item.dismissed_reason}
                  </div>
                )}
                {item.status !== 'dismissed' && actionMeta.retainedReason && (
                  <div className="px-2 py-1.5 rounded-md bg-slate-950/70 border border-slate-700 text-[11px] text-slate-200">
                    <strong>Retained note:</strong> {actionMeta.retainedReason}
                  </div>
                )}

                {item.status === 'resolved' && item.resolution_evidence && (
                  <div className="px-2 py-1.5 rounded-md bg-emerald-950/30 border border-emerald-500/30 text-[11px] text-emerald-100">
                    <strong>Resolved {formatEasternDateTime(item.resolved_at)}:</strong>{' '}
                    {item.resolution_evidence.cleared_reason || 'Condition cleared.'}
                  </div>
                )}

                {/* Side-by-Side Fuzzy Duplicate Candidate Comparison */}
                {isFuzzy && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {ev.pair.map((p, idx) => (
                      <div key={p.item_id || idx} className="p-2 rounded-lg bg-slate-950/70 border border-slate-800 flex items-start gap-2 text-[11px] min-w-0">
                        <AttentionItemThumbnail
                          src={p.image_url || null}
                          alt={p.item_name || p.sku || 'Candidate item'}
                          size="sm"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <AttentionSkuLink
                              sku={p.sku}
                              fallbackId={p.item_id}
                              ebayListingId={p.ebay_listing_id}
                            />
                            <span className="px-1.5 py-0 rounded bg-slate-800 text-slate-200 text-[9.5px] leading-4">{p.status}</span>
                          </div>
                          <div className="text-white font-semibold break-words leading-snug">{p.item_name}</div>
                          <div className="text-slate-300 font-mono text-[10.5px] break-words">
                            Auth: {p.authenticator || 'None'} | Cert: {p.cert_number || 'None'} | Price: {p.current_list_price != null ? fmtCurrency(p.current_list_price) : '--'}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleOpenItemInModal(item.rule, p.item_id, p.sku, p)}
                            className="text-cyan-300 hover:text-cyan-200 text-[10.5px] font-semibold underline cursor-pointer"
                          >
                            Open Item
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Compact Single-Row Footer (Clears when + Grouped Toggle) */}
                {(ev.clears_when || isGrouped) && (
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-0.5 text-[11px]">
                    {ev.clears_when ? (
                      <p className="text-slate-400 leading-snug min-w-0 flex-1 break-words">
                        {/^clears\b/i.test(String(ev.clears_when).trim()) ? (
                          ev.clears_when
                        ) : (
                          <>
                            <strong className="text-slate-300">Clears when:</strong> {ev.clears_when}
                          </>
                        )}
                      </p>
                    ) : <span />}
                    {isGrouped && (
                      <button
                        type="button"
                        onClick={() => toggleExpand(item.id)}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer shrink-0 whitespace-nowrap"
                      >
                        {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                        <span>{isExpanded ? 'Hide' : 'Show'} {ev.items.length} affected item(s)</span>
                      </button>
                    )}
                  </div>
                )}

                {/* Grouped Item Preview Chips (collapsed) & Table (expanded) */}
                {isGrouped && (
                  <div className="space-y-1.5">
                    {!isExpanded && ev.items.length > 0 && (
                      <div className="text-[10.5px] text-slate-300 flex flex-wrap gap-1">
                        {ev.items.slice(0, 5).map(row => (
                          <span key={row.item_id} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-950/70 border border-slate-800 max-w-full">
                            {row.sku && (
                              <AttentionSkuLink
                                sku={row.sku}
                                ebayListingId={row.ebay_listing_id}
                                className="text-[10.5px]"
                              />
                            )}
                            <span className="truncate max-w-[180px] text-slate-200">{row.item_name || 'Untitled'}</span>
                          </span>
                        ))}
                        {ev.items.length > 5 && (
                          <span className="text-slate-400 self-center">+{ev.items.length - 5} more</span>
                        )}
                      </div>
                    )}
                    {isExpanded && (
                      <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950/70">
                        <table className="w-full text-left text-[11px]">
                          <thead className="bg-slate-900/90 text-slate-300 uppercase text-[10px]">
                            <tr>
                              <th className="py-1.5 px-2.5">SKU</th>
                              <th className="py-1.5 px-2.5">Item</th>
                              {ev.items[0]?.days_listed !== undefined && (
                                <>
                                  <th className="py-1.5 px-2.5 whitespace-nowrap">Days Listed</th>
                                  <th className="py-1.5 px-2.5">Price</th>
                                  <th className="py-1.5 px-2.5">Floor</th>
                                  <th className="py-1.5 px-2.5 whitespace-nowrap">30d Views</th>
                                </>
                              )}
                              <th className="py-1.5 px-2.5 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/70">
                            {ev.items.map(row => (
                              <tr key={row.item_id} className="hover:bg-slate-900/50">
                                <td className="py-1.5 px-2.5 whitespace-nowrap">
                                  <AttentionSkuLink
                                    sku={row.sku}
                                    fallbackId={row.item_id}
                                    ebayListingId={row.ebay_listing_id}
                                  />
                                </td>
                                <td className="py-1.5 px-2.5 text-slate-100 max-w-[300px]">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <AttentionItemThumbnail
                                      src={row.image_url || row.primary_url || null}
                                      alt={row.item_name || row.sku || 'Item'}
                                      size="sm"
                                    />
                                    <span className="truncate">{row.item_name || 'Untitled'}</span>
                                  </div>
                                </td>
                                {ev.items[0]?.days_listed !== undefined && (
                                  <>
                                    <td className="py-1.5 px-2.5 font-mono text-slate-200 whitespace-nowrap">{row.days_listed}d</td>
                                    <td className="py-1.5 px-2.5 font-mono text-slate-200 whitespace-nowrap">{row.price != null ? fmtCurrency(row.price) : '--'}</td>
                                    <td className="py-1.5 px-2.5 font-mono text-slate-200 whitespace-nowrap">{row.floor != null ? fmtCurrency(row.floor) : '--'}</td>
                                    <td className="py-1.5 px-2.5 font-mono text-slate-200 whitespace-nowrap">{row.views_30d != null ? row.views_30d : '--'}</td>
                                  </>
                                )}
                                <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenItemInModal(item.rule, row.item_id, row.sku, row)}
                                    className="text-cyan-300 hover:text-cyan-200 font-semibold underline cursor-pointer"
                                  >
                                    Open
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Dismiss Modal (portaled, Escape closes, focus returns to trigger) */}
      {dismissTarget && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dismiss-attention-title"
          onClick={(e) => { if (e.target === e.currentTarget) closeDismissModal(); }}
        >
          <form
            onSubmit={handleConfirmDismiss}
            className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 id="dismiss-attention-title" className="text-base font-bold text-white">Dismiss Attention Item</h2>
                <p className="text-xs text-slate-300 mt-0.5 break-words">{dismissTarget.title}</p>
              </div>
              <button
                type="button"
                onClick={closeDismissModal}
                aria-label="Close dismiss dialog"
                className="p-1 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label htmlFor="dismiss-reason-input" className="block text-xs font-semibold text-slate-200 mb-1.5">
                Reason (required, audited)
              </label>
              <textarea
                ref={dismissInputRef}
                id="dismiss-reason-input"
                rows={3}
                value={dismissReason}
                onChange={e => setDismissReason(e.target.value)}
                placeholder="e.g. deliberate hold"
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-slate-100 outline-none focus:border-amber-500"
              />
              {dismissError && (
                <p role="alert" className="text-xs text-red-300 mt-1.5">{dismissError}</p>
              )}
            </div>
            {dismissTarget.rule === 'price_below_floor' && (
              <p className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg p-2">
                Current price and floor will be recorded. This item will automatically reopen if the price is cut further or the floor is raised.
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={closeDismissModal}
                className="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={dismissSubmitting}
                className="px-3.5 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
              >
                {dismissSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Dismiss</span>
              </button>
            </div>
          </form>
        </div>,
        document.body
      )}

      <ReconcileQueueModal
        isOpen={Boolean(reconcileTarget)}
        initialRunId={reconcileTarget?.runId || null}
        highlightItemId={reconcileTarget?.itemId || null}
        onClose={() => setReconcileTarget(null)}
        onAnyApplied={() => loadQueue()}
      />

      {conflictResolveTarget && (
        <SyncDiffModal
          isOpen={true}
          item={conflictResolveTarget.item}
          direction="pull"
          initialSection={conflictResolveTarget.initialSection}
          conflictGuidance={conflictResolveTarget.conflictGuidance}
          reconcileRunId={conflictResolveTarget.reconcileRunId}
          allowDirectionSwitch={true}
          onClose={() => setConflictResolveTarget(null)}
          onApplied={async (res) => {
            setConflictResolveTarget(null);
            setBanner({
              type: 'success',
              message: res?.message || 'Conflict resolved and Attention queue refreshed.'
            });
            await loadQueue();
          }}
          onDismissed={async (res) => {
            setBanner({
              type: 'success',
              message: res?.message || 'Conflict dismissed.'
            });
            await loadQueue();
          }}
        />
      )}

      <ReviewPriceChangeModal
        isOpen={Boolean(reviewPriceTarget)}
        itemId={reviewPriceTarget?.item_id}
        sku={reviewPriceTarget?.sku}
        itemName={reviewPriceTarget?.item_name}
        suggestedPrice={reviewPriceTarget?.suggested_price}
        onClose={() => setReviewPriceTarget(null)}
        onApplied={() => {
          setReviewPriceTarget(null);
          loadQueue();
        }}
      />

      <FixUnmatchedOrderModal
        isOpen={Boolean(fixOrderTarget)}
        attentionItem={fixOrderTarget}
        onClose={() => {
          setFixOrderTarget(null);
          setTimeout(() => fixOrderTriggerRef.current?.focus?.(), 10);
        }}
        onOpenShipping={() => onNavigate?.('sales?tab=shipping')}
        onResolved={async ({ message }) => {
          setFixOrderTarget(null);
          setTimeout(() => fixOrderTriggerRef.current?.focus?.(), 10);
          setBanner({
            type: 'success',
            message: message || 'Sale linked and Attention warning cleared.'
          });
          await loadQueue();
          fetchInventoryItems?.(1);
        }}
      />

      {/* Preview-First Migrate to Inventory API Modal (portaled, Escape closes, focus returns) */}
      {migrateTarget && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="migrate-attention-title"
          onClick={(e) => { if (e.target === e.currentTarget) closeMigrateModal(); }}
        >
          <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h2 id="migrate-attention-title" className="text-base font-bold text-white">
                  {ADOPT_LISTING_COPY.modalTitle}
                </h2>
                <p className="text-xs text-slate-300 mt-0.5 break-words">{migrateTarget.title}</p>
              </div>
              <button
                type="button"
                disabled={migrateExecuting}
                onClick={closeMigrateModal}
                className="text-slate-400 hover:text-white cursor-pointer flex-shrink-0"
                aria-label="Close adopt listing modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {migrateLoading && (
              <div className="flex items-center gap-2 text-xs text-slate-300 py-4">
                <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                <span>Checking live eBay listing and existing offers...</span>
              </div>
            )}

            {migrateError && (() => {
              const errInfo = formatStructuredModalError(
                migrateError,
                { defaultUnchanged: 'Outpost and your live eBay listing were not changed. Zero listings were ended.' }
              );
              return (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 break-words space-y-1">
                  <div className="font-bold">{errInfo.code}</div>
                  <div>{errInfo.reason}</div>
                  <div className="text-[11px] text-slate-200"><strong>Unchanged:</strong> {errInfo.unchanged}</div>
                  <div className="text-[11px] text-amber-200"><strong>Next step:</strong> {errInfo.nextStep}</div>
                </div>
              );
            })()}

            {migratePreview && !migrateLoading && (() => {
              const isAlreadyLinkedInfo = Boolean(
                migratePreview.already_linked ||
                migratePreview.no_action_needed ||
                migratePreview.adoption_mode === 'hydrate_detached_offer'
              );
              return (
              <div className="space-y-3">
                {isAlreadyLinkedInfo && (
                  <div
                    data-testid="adopt-no-action-info"
                    className="p-3 rounded-xl bg-cyan-500/10 border border-cyan-500/30 text-xs text-cyan-100 space-y-1"
                  >
                    <div className="font-bold text-cyan-200">{ADOPT_LISTING_COPY.alreadyLinkedTitle}</div>
                    <div>{ADOPT_LISTING_COPY.alreadyLinkedBody}</div>
                    {migratePreview.existing_offer_id && (
                      <div className="font-mono text-[11px] text-cyan-200 pt-0.5">
                        Linked Offer ID: {migratePreview.existing_offer_id}
                      </div>
                    )}
                    {migratePreview.unchanged_note && (
                      <div className="text-[11px] text-slate-200">
                        <strong>Unchanged:</strong> {migratePreview.unchanged_note}
                      </div>
                    )}
                  </div>
                )}

                <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-mono text-amber-300">Listing #{migratePreview.ebay_listing_id} (preserved, never ended)</span>
                    {migratePreview.sku && (
                      <span className="font-mono text-slate-300">SKU: {migratePreview.sku}</span>
                    )}
                  </div>
                  {migratePreview.live_listing?.live && (
                    <div className="text-slate-200 pt-1 space-y-0.5">
                      <div className="font-semibold text-white break-words">{migratePreview.live_listing.title}</div>
                      <div className="font-mono text-slate-300">
                        Status: {migratePreview.live_listing.status}
                        {migratePreview.live_listing.price != null ? ` | $${Number(migratePreview.live_listing.price).toFixed(2)}` : ''}
                      </div>
                    </div>
                  )}
                  {migratePreview.preserved_fields && (
                    <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-slate-800 text-[11px] text-slate-300">
                      <div>Price: <strong className="text-white">{migratePreview.preserved_fields.price != null ? `$${Number(migratePreview.preserved_fields.price).toFixed(2)}` : 'Preserved'}</strong></div>
                      <div>Qty: <strong className="text-white">{migratePreview.preserved_fields.quantity ?? 1}</strong></div>
                      <div>Description: <strong className="text-white">{migratePreview.preserved_fields.description_source === 'omitted_by_ebay_api' ? 'Not returned by eBay API' : `${migratePreview.preserved_fields.description_length || 0} chars`}</strong></div>
                      <div>Photos: <strong className="text-white">{migratePreview.preserved_fields.photo_count ?? 0}</strong> | Specifics: <strong className="text-white">{migratePreview.preserved_fields.specifics_count ?? 0}</strong></div>
                      <div className="col-span-2">Policies: <strong className="text-white">{migratePreview.preserved_fields.policies?.present ? 'Present (preserved)' : 'Adopted from Seller Hub listing'}</strong></div>
                    </div>
                  )}
                </div>

                {migratePreview.relist_alternative && (
                  <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-700 text-[11px] text-slate-200 space-y-1">
                    <div className="font-bold text-amber-200">{ADOPT_LISTING_COPY.relistAlternativeTitle}</div>
                    <div>{migratePreview.relist_alternative}</div>
                  </div>
                )}

                {Array.isArray(migratePreview.warnings) && migratePreview.warnings.length > 0 && (
                  <ul className="space-y-1 text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 list-disc pl-7">
                    {migratePreview.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
              );
            })()}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                ref={migrateCancelBtnRef}
                type="button"
                disabled={migrateExecuting}
                onClick={closeMigrateModal}
                className="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
              >
                {migratePreview && (migratePreview.already_linked || migratePreview.no_action_needed || migratePreview.adoption_mode === 'hydrate_detached_offer') ? 'Close' : 'Cancel'}
              </button>
              {migratePreview && (migratePreview.already_linked || migratePreview.no_action_needed || migratePreview.adoption_mode === 'hydrate_detached_offer') && migrateTarget?.status === 'open' && (
                <button
                  type="button"
                  onClick={() => {
                    const targetItem = migrateTarget;
                    const triggerEl = migrateTriggerRef.current;
                    closeMigrateModal();
                    openDismissModal(targetItem, triggerEl, ADOPT_LISTING_COPY.defaultDismissReason);
                  }}
                  className="px-3.5 py-2 rounded-xl text-xs font-bold bg-cyan-500 hover:bg-cyan-400 text-slate-950 flex items-center gap-1.5 cursor-pointer"
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  <span>{ADOPT_LISTING_COPY.dismissNoticeLabel}</span>
                </button>
              )}
              {migratePreview?.preview_token && !(migratePreview.already_linked || migratePreview.no_action_needed || migratePreview.adoption_mode === 'hydrate_detached_offer') && (
                <button
                  type="button"
                  disabled={migrateExecuting || migrateLoading}
                  onClick={handleConfirmMigrate}
                  className="px-3.5 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
                >
                  {migrateExecuting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {migrateExecuting
                      ? 'Migrating...'
                      : (migratePreview.action === 'adopt_existing_offer' ? 'Link Existing Offer' : 'Confirm Migration')}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
