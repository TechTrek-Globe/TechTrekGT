import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle, AlertCircle, Info, CheckCircle2, RefreshCw, Loader2,
  ChevronDown, ChevronRight, Clock, RotateCcw, EyeOff, ExternalLink,
  GitCompare, Layers, X, ShieldAlert, Package
} from 'lucide-react';
import {
  getAttention,
  runAttentionDetection,
  dismissAttentionItem,
  snoozeAttentionItem,
  reopenAttentionItem,
  refreshBatchComps,
  verifyPhotosBatch,
  previewMigrateEbayListing,
  executeMigrateEbayListing
} from '../utils/auctionApi';
import { formatEasternDateTime } from '../utils/dateFormat';
import { fmtCurrency } from '../utils/formulaPreview';
import { useInventory } from '../context/InventoryContext';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';
import { ReviewPriceChangeModal } from './comps/ReviewPriceChangeModal';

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
  { id: 'info', label: 'Info' }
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
  info: {
    badge: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
    border: 'border-slate-700/80',
    icon: Info,
    iconCls: 'text-cyan-400'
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

const EVIDENCE_SKIP_KEYS = new Set([
  'items', 'pair', 'clears_when', 'grouped', 'bulk_edit_supported',
  'candidate_only', 'never_auto_merge', 'dismiss_snapshot',
  'last_member_cleared', 'source', 'safeguard', 'mode', 'image_url', 'deep_link'
]);

const EVIDENCE_HUMAN_ORDER = [
  'title_snapshot',
  'item_name',
  'ebay_title',
  'sku',
  'gross_sale_price',
  'gross_item_amount',
  'claim_amount',
  'refund_amount',
  'offer_price',
  'price',
  'item_landed',
  'current_list_price',
  'ebay_price',
  'outpost_price',
  'fb_list_price',
  'fb_floor_price',
  'fb_sold_price',
  'floor',
  'floor_price',
  'suggested_price',
  'recorded_platform_fees',
  'ebay_final_value_fee',
  'recorded_shipping_cost',
  'ebay_shipping_label_cost',
  'buyer_handle',
  'platform',
  'sale_platform',
  'sale_date',
  'order_created_at',
  'ship_by_date',
  'response_due_at',
  'expires_at'
];

const EVIDENCE_ID_KEYS = new Set([
  'ebay_listing_id',
  'ebay_order_id',
  'sale_id',
  'case_id',
  'offer_id',
  'run_id',
  'last_run_id',
  'snapshot_id',
  'item_id'
]);

const EVIDENCE_CURRENCY_KEYS = new Set([
  'gross_sale_price',
  'gross_item_amount',
  'claim_amount',
  'refund_amount',
  'offer_price',
  'price',
  'item_landed',
  'current_list_price',
  'ebay_price',
  'outpost_price',
  'fb_list_price',
  'fb_floor_price',
  'fb_sold_price',
  'floor',
  'floor_price',
  'suggested_price',
  'recorded_platform_fees',
  'ebay_final_value_fee',
  'recorded_shipping_cost',
  'ebay_shipping_label_cost',
  'benchmark',
  'net_profit_now',
  'net_profit_at_suggested',
  'shortfall'
]);

function evidenceSortRank(key) {
  const humanIdx = EVIDENCE_HUMAN_ORDER.indexOf(key);
  if (humanIdx !== -1) return humanIdx;
  if (EVIDENCE_ID_KEYS.has(key)) return 1000 + Array.from(EVIDENCE_ID_KEYS).indexOf(key);
  return 500;
}

function formatEvidenceEntries(evidence) {
  if (!evidence || typeof evidence !== 'object') return [];
  return Object.entries(evidence)
    .filter(([k, v]) => !EVIDENCE_SKIP_KEYS.has(k) && v !== null && v !== undefined && v !== '' && typeof v !== 'object')
    .sort(([a], [b]) => evidenceSortRank(a) - evidenceSortRank(b))
    .slice(0, 14)
    .map(([k, v]) => {
      let value;
      if (EVIDENCE_CURRENCY_KEYS.has(k) && Number.isFinite(Number(v))) {
        value = fmtCurrency(Number(v));
      } else if (k.endsWith('_at') || k === 'refresh_token_exp' || k === 'resets_at' || k === 'ship_by_date') {
        value = formatEasternDateTime(String(v));
      } else if (typeof v === 'boolean') {
        value = v ? 'Yes' : 'No';
      } else {
        value = String(v);
      }
      return {
        label: k.replace(/_/g, ' '),
        value
      };
    });
}

function AttentionItemThumbnail({ src, alt }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div className="w-8 h-8 rounded-lg border border-slate-700/70 bg-slate-900/90 flex items-center justify-center flex-shrink-0">
        <Package className="w-4 h-4 text-slate-500" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt || 'Item thumbnail'}
      loading="lazy"
      onError={() => setFailed(true)}
      className="w-8 h-8 rounded-lg object-cover border border-slate-700/70 bg-slate-900/90 flex-shrink-0"
    />
  );
}

export function AttentionView({ onNavigate }) {
  const initial = readInitialFilterParams();
  const [statusFilter, setStatusFilter] = useState(initial.status);
  const [severityFilter, setSeverityFilter] = useState(initial.severity);
  const [ruleFilter, setRuleFilter] = useState(initial.rule);
  const [itemIdFilter, setItemIdFilter] = useState(initial.item_id);

  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState({ open_total: 0, critical: 0, warning: 0, info: 0, snoozed: 0, dismissed: 0, resolved: 0, by_rule: {} });
  const [latestRun, setLatestRun] = useState(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState(null);
  const [expandedIds, setExpandedIds] = useState({});
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [reviewPriceTarget, setReviewPriceTarget] = useState(null);
  const [refreshingComps, setRefreshingComps] = useState(false);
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
  const [migrateError, setMigrateError] = useState('');
  const migrateTriggerRef = useRef(null);
  const migrateCancelBtnRef = useRef(null);

  let inventoryCtx = null;
  try { inventoryCtx = useInventory(); } catch (_) {}
  const setSearch = inventoryCtx?.setSearch;
  const setStatusInvFilter = inventoryCtx?.setStatusFilter;
  const setPendingCommandAction = inventoryCtx?.setPendingCommandAction;
  const refreshAttentionSummary = inventoryCtx?.refreshAttentionSummary;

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
        setLatestRun(res.latest_run || null);
      }
      refreshAttentionSummary?.();
    } catch (e) {
      if (reqId === fetchReqIdRef.current) {
        setError(e?.message || 'Failed to load Attention Queue.');
      }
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
    setMigrateError('');
    setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
  };

  const openMigrateModal = async (attItem, triggerEl) => {
    migrateTriggerRef.current = triggerEl || null;
    setMigrateTarget(attItem);
    setMigratePreview(null);
    setMigrateError('');
    setMigrateLoading(true);
    try {
      const preview = await previewMigrateEbayListing(attItem.item_id);
      setMigratePreview(preview);
    } catch (e) {
      setMigrateError(e?.message || 'Failed to preview listing migration.');
    } finally {
      setMigrateLoading(false);
    }
  };

  const handleConfirmMigrate = async () => {
    if (!migrateTarget?.item_id || !migratePreview?.preview_token) return;
    setMigrateExecuting(true);
    setMigrateError('');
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
      setMigrateError(e?.message || 'Migration failed.');
    } finally {
      setMigrateExecuting(false);
    }
  };

  const openDismissModal = (item, triggerEl) => {
    dismissTriggerRef.current = triggerEl || null;
    setDismissReason('');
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
            Unified duplicate, mismatch, pricing, data-quality, aging, and pipeline-health alerts. No automatic fixes: review before changing data.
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

      {/* Summary Severity Pills */}
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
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
          onClick={() => { setStatusFilter('open'); setSeverityFilter('info'); }}
          className="p-3 rounded-xl border bg-slate-900/60 border-slate-800 text-slate-200 text-left transition-all cursor-pointer"
        >
          <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-300">Info</div>
          <div className="text-xl font-black font-mono mt-0.5">{counts.info}</div>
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
        <div className="space-y-3">
          {items.map(item => {
            const st = SEVERITY_STYLES[item.severity] || SEVERITY_STYLES.info;
            const SevIcon = st.icon;
            const ev = item.evidence || {};
            const isGrouped = Boolean(ev.grouped && Array.isArray(ev.items));
            const isFuzzy = Boolean(ev.candidate_only && Array.isArray(ev.pair));
            const isExpanded = Boolean(expandedIds[item.id]);
            const evidenceEntries = formatEvidenceEntries(ev);

            return (
              <div
                key={item.id}
                data-attention-rule={item.rule}
                className={`p-3.5 sm:p-4 rounded-2xl bg-slate-900/75 border ${st.border} space-y-3 min-w-0`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <SevIcon className={`w-4 h-4 mt-0.5 flex-shrink-0 ${st.iconCls}`} />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`px-2 py-0.5 rounded border text-[10px] font-bold uppercase ${st.badge}`}>
                          {item.severity}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] font-semibold text-slate-200">
                          {item.rule_label}
                        </span>
                        {isFuzzy && (
                          <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[10px] font-bold text-amber-200">
                            Candidate only (never auto-merged)
                          </span>
                        )}
                        <span className="text-[10px] font-mono text-slate-400">
                          Seen {item.occurrence_count}x
                        </span>
                      </div>
                      <h3 className="text-sm font-bold text-white break-words">{item.title}</h3>
                      {item.item_id && !isGrouped && !isFuzzy && (
                        <div className="flex items-center gap-2 pt-0.5 min-w-0">
                          <AttentionItemThumbnail
                            src={ev.image_url || item.image_url || null}
                            alt={ev.item_name || item.item_name || item.sku || 'Item'}
                          />
                          <div className="min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                            {(ev.sku || item.sku) && (
                              <span className="font-mono font-bold text-amber-300 whitespace-nowrap">
                                {ev.sku || item.sku}
                              </span>
                            )}
                            {(ev.item_name || item.item_name) && (
                              <span className="text-slate-200 font-medium break-words">
                                {ev.item_name || item.item_name}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                      <div className="text-[11px] text-slate-300 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>First seen: {formatEasternDateTime(item.first_seen_at)}</span>
                        <span>Last seen: {formatEasternDateTime(item.last_seen_at)}</span>
                        {item.status === 'snoozed' && item.snoozed_until && (
                          <span className="text-amber-200 flex items-center gap-1">
                            <Clock className="w-3 h-3" /> Wakes: {formatEasternDateTime(item.snoozed_until)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.item_id && !isGrouped && !isFuzzy && (
                      <button
                        type="button"
                        onClick={() => {
                          if (['price_above_market', 'price_below_market'].includes(item.rule) && setPendingCommandAction) {
                            setPendingCommandAction({ type: 'open_item_tab', item_id: item.item_id, sku: item.sku, tab: 'comps' });
                            onNavigate?.('inventory');
                          } else if (['photo_url_broken', 'photo_duplicate_across_items', 'photo_ebay_parity_drift', 'photo_hologram_mismatch'].includes(item.rule) && setPendingCommandAction) {
                            setPendingCommandAction({ type: 'open_item_tab', item_id: item.item_id, sku: item.sku, tab: 'details' });
                            onNavigate?.('inventory');
                          } else {
                            handleOpenItem(item.item_id, item.sku);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" /> Open Item
                      </button>
                    )}
                    {ev?.fb_listing_url && (
                      <a
                        href={ev.fb_listing_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-sky-500/15 hover:bg-sky-500/25 text-sky-200 border border-sky-500/35 flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" /> Open FB Post
                      </a>
                    )}
                    {ev?.ebay_url && item.rule === 'cross_list_double_sell_ebay_active' && (
                      <a
                        href={ev.ebay_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 border border-rose-500/35 flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" /> Review eBay Listing
                      </a>
                    )}
                    {ev?.deep_link?.type === 'review_price_change' && !ev.reprice_locked && ev.suggested_price > 0 && (
                      <button
                        type="button"
                        onClick={() => setReviewPriceTarget({
                          item_id: ev.deep_link.item_id || item.item_id,
                          sku: ev.sku || item.sku,
                          item_name: ev.item_name || item.title,
                          suggested_price: ev.deep_link.suggested_price
                        })}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35 flex items-center gap-1 cursor-pointer"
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
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                      >
                        {checkingPhotosBatch ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                        Check Photo Health (Max 10)
                      </button>
                    )}
                    {item.rule === 'listed_without_ebay_id' && ev.migrate_eligible && item.item_id && (
                      <button
                        type="button"
                        onClick={(e) => openMigrateModal(item, e.currentTarget)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" /> Migrate to Inventory API
                      </button>
                    )}
                    {item.rule === 'comp_snapshot_stale' && (
                      <button
                        type="button"
                        disabled={refreshingComps}
                        onClick={async () => {
                          setRefreshingComps(true);
                          setError('');
                          try {
                            const res = await refreshBatchComps({ mode: 'stalest' });
                            setBanner({
                              type: 'success',
                              message: `Refreshed ${res?.refreshed ?? 0} stale item(s) via Browse API (${res?.subrequest_count ?? 0} subrequests).`
                            });
                            await loadQueue();
                          } catch (e) {
                            setError(e?.message || 'Batch comp refresh failed.');
                          } finally {
                            setRefreshingComps(false);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                      >
                        {refreshingComps ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                        Refresh market comps
                      </button>
                    )}
                    {ev.source === 'reconcile' && (
                      <button
                        type="button"
                        onClick={() => setReconcileOpen(true)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <GitCompare className="w-3 h-3" /> Review Diff
                      </button>
                    )}
                    {ev.tab && ['shipping', 'returns', 'fees', 'offers'].includes(ev.tab) && (
                      <button
                        type="button"
                        onClick={() => onNavigate?.(`sales?tab=${ev.tab}`)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3 h-3" /> Open {ev.tab === 'shipping' ? 'Shipping' : ev.tab === 'returns' ? 'Returns' : ev.tab === 'fees' ? 'Fees & Payouts' : 'Offers'}
                      </button>
                    )}
                    {isGrouped && ev.bulk_edit_supported && (
                      <button
                        type="button"
                        onClick={() => handleBulkEditDeepLink(ev.items)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <Layers className="w-3 h-3" /> Bulk Edit
                      </button>
                    )}
                    {item.status === 'open' && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => openDismissModal(item, e.currentTarget)}
                          className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 cursor-pointer"
                        >
                          <EyeOff className="w-3 h-3" /> Dismiss
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSnooze(item, 7)}
                          className="px-2 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-700 cursor-pointer"
                        >
                          Snooze 7d
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSnooze(item, 30)}
                          className="px-2 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-700 cursor-pointer"
                        >
                          Snooze 30d
                        </button>
                      </>
                    )}
                    {(item.status === 'snoozed' || item.status === 'dismissed') && (
                      <button
                        type="button"
                        onClick={() => handleReopen(item)}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" /> Reopen
                      </button>
                    )}
                  </div>
                </div>

                {/* Evidence Key-Value Grid */}
                {evidenceEntries.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 text-[11px]">
                    {evidenceEntries.map(entry => (
                      <div key={entry.label} className="min-w-0">
                        <span className="text-slate-400 uppercase text-[9.5px] font-semibold block">{entry.label}</span>
                        <span className="text-slate-100 font-mono break-words">{entry.value}</span>
                      </div>
                    ))}
                  </div>
                )}

                {ev.safeguard && (
                  <p className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-1.5">
                    {ev.safeguard}
                  </p>
                )}

                {ev.clears_when && (
                  <p className="text-[11px] text-slate-300">
                    <strong className="text-slate-200">Clears when:</strong> {ev.clears_when}
                  </p>
                )}

                {item.status === 'dismissed' && item.dismissed_reason && (
                  <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-700 text-[11px] text-slate-200">
                    <strong>Dismissed ({item.dismissed_by || 'unknown'}):</strong> {item.dismissed_reason}
                  </div>
                )}

                {item.status === 'resolved' && item.resolution_evidence && (
                  <div className="p-2.5 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-[11px] text-emerald-100">
                    <strong>Resolved {formatEasternDateTime(item.resolved_at)}:</strong>{' '}
                    {item.resolution_evidence.cleared_reason || 'Condition cleared.'}
                  </div>
                )}

                {/* Side-by-Side Fuzzy Duplicate Candidate Comparison */}
                {isFuzzy && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {ev.pair.map((p, idx) => (
                      <div key={p.item_id || idx} className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1 text-[11px] min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-bold text-amber-300">{p.sku || p.item_id}</span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px]">{p.status}</span>
                        </div>
                        <div className="text-white font-semibold break-words">{p.item_name}</div>
                        <div className="text-slate-300 font-mono">
                          Auth: {p.authenticator || 'None'} | Cert: {p.cert_number || 'None'} | Price: {p.current_list_price != null ? fmtCurrency(p.current_list_price) : '--'}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleOpenItem(p.item_id, p.sku)}
                          className="text-cyan-300 hover:text-cyan-200 text-[11px] font-semibold underline cursor-pointer"
                        >
                          Open Item
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Expandable Grouped Item Rows */}
                {isGrouped && (
                  <div className="space-y-2">
                    {!isExpanded && ev.items.length > 0 && (
                      <div className="text-[11px] text-slate-300 flex flex-wrap gap-x-2 gap-y-1">
                        {ev.items.slice(0, 5).map(row => (
                          <span key={row.item_id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-950/70 border border-slate-800 max-w-full">
                            {row.sku && <span className="font-mono text-amber-300 whitespace-nowrap">{row.sku}</span>}
                            <span className="truncate max-w-[200px] text-slate-200">{row.item_name || 'Untitled'}</span>
                          </span>
                        ))}
                        {ev.items.length > 5 && (
                          <span className="text-slate-400 self-center">+{ev.items.length - 5} more</span>
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleExpand(item.id)}
                      className="flex items-center gap-1.5 text-xs font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
                    >
                      {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      <span>{isExpanded ? 'Hide' : 'Show'} {ev.items.length} affected item(s)</span>
                    </button>
                    {isExpanded && (
                      <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/70">
                        <table className="w-full text-left text-[11px]">
                          <thead className="bg-slate-900/90 text-slate-300 uppercase text-[10px]">
                            <tr>
                              <th className="py-2 px-3">SKU</th>
                              <th className="py-2 px-3">Item</th>
                              {ev.items[0]?.days_listed !== undefined && (
                                <>
                                  <th className="py-2 px-3">Days Listed</th>
                                  <th className="py-2 px-3">Price</th>
                                  <th className="py-2 px-3">Floor</th>
                                  <th className="py-2 px-3">30d Views</th>
                                </>
                              )}
                              <th className="py-2 px-3 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/70">
                            {ev.items.map(row => (
                              <tr key={row.item_id} className="hover:bg-slate-900/50">
                                <td className="py-2 px-3 font-mono text-amber-300 whitespace-nowrap">{row.sku || row.item_id}</td>
                                <td className="py-2 px-3 text-slate-100 max-w-[260px] truncate">{row.item_name || 'Untitled'}</td>
                                {ev.items[0]?.days_listed !== undefined && (
                                  <>
                                    <td className="py-2 px-3 font-mono text-slate-200 whitespace-nowrap">{row.days_listed}d</td>
                                    <td className="py-2 px-3 font-mono text-slate-200 whitespace-nowrap">{row.price != null ? fmtCurrency(row.price) : '--'}</td>
                                    <td className="py-2 px-3 font-mono text-slate-200 whitespace-nowrap">{row.floor != null ? fmtCurrency(row.floor) : '--'}</td>
                                    <td className="py-2 px-3 font-mono text-slate-200 whitespace-nowrap">{row.views_30d != null ? row.views_30d : '--'}</td>
                                  </>
                                )}
                                <td className="py-2 px-3 text-right whitespace-nowrap">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenItem(row.item_id, row.sku)}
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
        isOpen={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        onAnyApplied={() => loadQueue()}
      />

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
                  Migrate to eBay Inventory API
                </h2>
                <p className="text-xs text-slate-300 mt-0.5 break-words">{migrateTarget.title}</p>
              </div>
              <button
                type="button"
                disabled={migrateExecuting}
                onClick={closeMigrateModal}
                className="text-slate-400 hover:text-white cursor-pointer flex-shrink-0"
                aria-label="Close migration modal"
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

            {migrateError && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 break-words">
                {migrateError}
              </div>
            )}

            {migratePreview && !migrateLoading && (
              <div className="space-y-3">
                <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-mono text-amber-300">Listing #{migratePreview.ebay_listing_id}</span>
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
                </div>

                {Array.isArray(migratePreview.warnings) && migratePreview.warnings.length > 0 && (
                  <ul className="space-y-1 text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 list-disc pl-7">
                    {migratePreview.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                ref={migrateCancelBtnRef}
                type="button"
                disabled={migrateExecuting}
                onClick={closeMigrateModal}
                className="px-3 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              {migratePreview?.preview_token && (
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
