import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  DollarSign, TrendingUp, Package, Gavel, Clock, BarChart2,
  RefreshCw, Loader2, AlertCircle, ShieldCheck, ShoppingBag,
  Layers, Tag, ArrowRight, TrendingDown, Sparkles, Lock,
  CheckCircle2, Info, X
} from 'lucide-react';
import {
  getDashboard,
  runAttentionDetection,
  getOperationsSummary,
  verifyPhotosBatch,
  syncAllPipelines
} from '../utils/auctionApi';
import { fmtCurrency, fmtPct } from '../utils/formulaPreview';
import { formatEasternDate, formatEasternDateTime } from '../utils/dateFormat';
import {
  selectAttentionCounts,
  selectCompletenessCounts,
  selectPhotoHealth,
  selectPortfolioValue,
  selectAgingRepriceCount
} from '../utils/canonicalMetrics';
import {
  PLAIN_ENGLISH_LABELS,
  PLAIN_ENGLISH_TOOLTIPS,
  formatQualityScore,
  formatChecksUsed
} from '../utils/plainEnglishCopy';
import { MarketAlertsPanel } from './dashboard/MarketAlertsPanel';
import { AgingMarkdownModal } from './inventory/AgingMarkdownModal';
import { NonVinePnlCard } from './dashboard/NonVinePnlCard';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';
import { TileErrorBoundary } from './ui/ErrorBoundary';
import { useInventory } from '../context/InventoryContext';

const REPORT_TABS = [
  { id: 'monthly_categories', label: 'Monthly & Categories' },
  { id: 'non_vine', label: 'Non-Vine Cash Flow' },
  { id: 'store_reports', label: 'Store Reports' },
  { id: 'channels_auth', label: 'Channels & Auth' },
  { id: 'profitability', label: 'Profitability' },
  { id: 'activity', label: 'Recent Activity' }
];

export function DashboardView({ onNavigate, initialData = null }) {
  const [data, setData] = useState(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState('');
  const [degradedNotices, setDegradedNotices] = useState([]);
  const [freshnessOpen, setFreshnessOpen] = useState(false);
  const [activeReportTab, setActiveReportTab] = useState('monthly_categories');
  const [repriceModalOpen, setRepriceModalOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [attrTab, setAttrTab] = useState('by_category');
  const fetchRequestIdRef = useRef(0);
  const freshnessRef = useRef(null);

  // Safe access to InventoryContext if available
  let inventoryCtx = null;
  try {
    inventoryCtx = useInventory();
  } catch (_) {
    // Rendered outside of InventoryProvider (e.g. in isolated test)
  }

  const setStatusFilter = inventoryCtx?.setStatusFilter;
  const setSearch = inventoryCtx?.setSearch;
  const isEbaySyncing = Boolean(inventoryCtx?.ebaySyncing);
  const attentionSummary = inventoryCtx?.attentionSummary || null;
  const refreshAttentionSummary = inventoryCtx?.refreshAttentionSummary;
  const completenessSummary = inventoryCtx?.completenessSummary || null;
  const completenessMap = inventoryCtx?.completenessMap || null;
  const listedCounts = data?.listed_counts || inventoryCtx?.listedCounts || null;
  const photoSummary = inventoryCtx?.photoSummary || null;
  const refreshPhotoSummary = inventoryCtx?.refreshPhotoSummary;
  const setDataHealthFilter = inventoryCtx?.setDataHealthFilter;
  const setPendingCommandAction = inventoryCtx?.setPendingCommandAction;

  const [runningAttention, setRunningAttention] = useState(false);
  const [checkingPhotosBatch, setCheckingPhotosBatch] = useState(false);
  const [photoBatchMsg, setPhotoBatchMsg] = useState(null);
  const [opsSummary, setOpsSummary] = useState(null);
  const opsReqIdRef = useRef(0);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncAllMsg, setSyncAllMsg] = useState(null);

  const addDegradedNotice = useCallback((id, message) => {
    setDegradedNotices(prev => (prev.some(n => n.id === id) ? prev : [...prev, { id, message }]));
  }, []);

  const clearDegradedNotice = useCallback((id) => {
    setDegradedNotices(prev => prev.filter(n => n.id !== id));
  }, []);

  useEffect(() => {
    if (!freshnessOpen) return;
    const onPointerDown = (e) => {
      if (freshnessRef.current && !freshnessRef.current.contains(e.target)) {
        setFreshnessOpen(false);
      }
    };
    const onEsc = (e) => {
      if (e.key === 'Escape') setFreshnessOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [freshnessOpen]);

  const loadOpsSummary = useCallback(async () => {
    const reqId = ++opsReqIdRef.current;
    try {
      const res = await getOperationsSummary();
      if (reqId === opsReqIdRef.current) {
        setOpsSummary(res);
        clearDegradedNotice('ops');
      }
    } catch (_) {
      if (reqId === opsReqIdRef.current) {
        addDegradedNotice('ops', 'Operations counts (shipping, cases, fee mismatches) could not refresh.');
      }
    }
  }, [addDegradedNotice, clearDegradedNotice]);

  useEffect(() => {
    loadOpsSummary();
  }, [loadOpsSummary]);

  const handleRunAttentionFromDashboard = async () => {
    setRunningAttention(true);
    try {
      await runAttentionDetection({ mode: 'full' });
      await refreshAttentionSummary?.();
      clearDegradedNotice('attention');
    } catch (e) {
      addDegradedNotice('attention', e?.message || 'Attention check failed to run.');
    } finally {
      setRunningAttention(false);
    }
  };

  const handleCheckPhotosBatch = async () => {
    setCheckingPhotosBatch(true);
    setPhotoBatchMsg(null);
    try {
      const res = await verifyPhotosBatch({ primary_only: true });
      setPhotoBatchMsg({
        type: 'success',
        text: `Checked ${res?.checked ?? 0} item(s): ${res?.broken_found ?? 0} broken (${formatChecksUsed(res?.subrequest_count ?? 0, res?.subrequest_ceiling ?? 25)}).`
      });
      await refreshPhotoSummary?.();
      await refreshAttentionSummary?.();
    } catch (e) {
      setPhotoBatchMsg({ type: 'error', text: e?.message || 'Batch photo link check failed.' });
    } finally {
      setCheckingPhotosBatch(false);
    }
  };

  const fetchDashboard = useCallback(async () => {
    const reqId = ++fetchRequestIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getDashboard();
      if (reqId === fetchRequestIdRef.current) {
        setData(res);
      }
    } catch (err) {
      if (reqId === fetchRequestIdRef.current) {
        setError(err.message || 'Failed to load dashboard.');
      }
    } finally {
      if (reqId === fetchRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    fetchDashboard();
  }, [fetchDashboard]);

  const handleSyncAll = async () => {
    setSyncingAll(true);
    setSyncAllMsg(null);
    try {
      const res = await syncAllPipelines();
      const s = res?.steps || {};
      setSyncAllMsg({
        type: res?.status === 'failed' ? 'error' : 'success',
        text: `Sync All (${res?.status || 'success'}): Listings ${s.listing_pull?.status || 'ok'}, Operations ${s.operations_pull?.status || 'ok'}, Reconcile ${s.reconcile?.status || 'ok'}, Attention ${s.attention?.status || 'ok'} (${formatChecksUsed(res?.total_subrequests ?? 0, res?.subrequest_ceiling ?? 50)}).`
      });
      await Promise.all([
        fetchDashboard(),
        loadOpsSummary(),
        refreshAttentionSummary?.()
      ]);
    } catch (e) {
      setSyncAllMsg({ type: 'error', text: e?.message || 'Sync All failed.' });
    } finally {
      setSyncingAll(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="flex flex-col items-center justify-center h-96 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin text-amber-400 mb-3" />
        <p className="text-sm font-semibold text-slate-300">Loading Portfolio Summary...</p>
        <p className="text-xs text-slate-500 mt-1">Aggregating inventory cost and sales velocity</p>
      </div>
    );
  }

  if (!data && !loading && error) {
    return (
      <div className="flex flex-col items-center justify-center h-96 text-slate-400 max-w-md mx-auto text-center p-6">
        <AlertCircle className="w-12 h-12 text-red-400 mb-4" />
        <h2 className="text-lg font-bold text-white mb-2">Unable to Load Dashboard</h2>
        <p className="text-sm text-slate-400 mb-6">{error}</p>
        <button
          type="button"
          onClick={fetchDashboard}
          className="flex items-center gap-2 px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl text-xs transition-colors cursor-pointer"
        >
          <RefreshCw className="w-4 h-4" />
          Retry Connection
        </button>
      </div>
    );
  }

  const inv = data?.inventory && typeof data.inventory === 'object' ? data.inventory : {};
  const sales = data?.sales && typeof data.sales === 'object' ? data.sales : {};
  const aging = selectAgingRepriceCount(data?.aging_summary);
  const portfolio = selectPortfolioValue({ dashboardInventory: inv });
  const attention = selectAttentionCounts(attentionSummary);
  const quality = selectCompletenessCounts(completenessSummary);
  const photoHealth = selectPhotoHealth(photoSummary, completenessMap || completenessSummary);

  const stagnantListings = Array.isArray(data?.stagnant_listings) ? data.stagnant_listings : [];
  const unlistedQueue = Array.isArray(data?.unlisted_queue) ? data.unlisted_queue : [];
  const categories = Array.isArray(data?.categories) ? data.categories : [];
  const authenticators = Array.isArray(data?.authenticators) ? data.authenticators : [];
  const platformStats = Array.isArray(data?.platforms) ? data.platforms : [];
  const monthlyTrend = Array.isArray(data?.monthly_trend) ? data.monthly_trend : [];
  const recentSales = Array.isArray(data?.recent_sales) ? data.recent_sales : [];
  const recentAcquisitions = Array.isArray(data?.recent_acquisitions) ? data.recent_acquisitions : [];
  const rawAttribution = data?.attribution && typeof data.attribution === 'object' ? data.attribution : {};
  const attribution = {
    by_category: Array.isArray(rawAttribution.by_category) ? rawAttribution.by_category : [],
    by_authenticator: Array.isArray(rawAttribution.by_authenticator) ? rawAttribution.by_authenticator : [],
    by_source_vendor: Array.isArray(rawAttribution.by_source_vendor) ? rawAttribution.by_source_vendor : []
  };
  const storeReports = Array.isArray(data?.store_reports) && data.store_reports.length > 0
    ? data.store_reports
    : (Array.isArray(attentionSummary?.store_reports) ? attentionSummary.store_reports : []);

  const listedItemsCount = Number(inv.listed_items) || 0;
  const availableItemsCount = Number(inv.available_items) || 0;
  const activeCount = availableItemsCount + listedItemsCount;
  const listingCoveragePct = activeCount > 0 ? listedItemsCount / activeCount : 0;
  const maxMonthlyGross = Math.max(...monthlyTrend.map(m => Number(m?.gross_volume) || 0), 100);
  const freshness = data?.freshness && typeof data.freshness === 'object' ? data.freshness : {};
  const fmtTs = (ts) => (ts ? formatEasternDateTime(ts) : 'Not yet run');
  const oc = opsSummary?.counts && typeof opsSummary.counts === 'object' ? opsSummary.counts : {};
  const funds = opsSummary?.funds && typeof opsSummary.funds === 'object' ? opsSummary.funds : null;
  const totalNetProfit = Number(sales.total_net_profit) || 0;
  const blendedRoi = Number(sales.blended_roi) || 0;
  const avgDaysToSell = sales.avg_days_to_sell ?? 0;

  const openReportItems = (report) => {
    const ev = report?.evidence || {};
    const isGrouped = Boolean(ev.grouped && Array.isArray(ev.items));
    if (isGrouped) {
      const ids = ev.items.map(r => r.item_id).filter(Boolean);
      setStatusFilter?.('Listed');
      setSearch?.('');
      if (setPendingCommandAction && ids.length > 0) {
        setPendingCommandAction({ type: 'select_bulk_items', item_ids: ids });
      }
      onNavigate?.('inventory');
      return;
    }
    const targetSku = ev.sku || report.sku || '';
    setStatusFilter?.('');
    setSearch?.(targetSku || report.item_id || '');
    onNavigate?.('inventory');
  };

  return (
    <div className="w-full flex-1 min-h-0 overflow-y-auto space-y-[var(--section-gap)] pb-4 pr-1">
      {/* Screen 1: Header + Attention/Ops + KPIs + Action Focus */}
      <section className="space-y-3" data-testid="dashboard-screen-1">
        {/* 1. Header with single primary CTA (Sync All) + inline Auto-Sync freshness popover */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <h1 className="text-lg font-black text-white flex items-center gap-1.5">
              <BarChart2 className="w-5 h-5 text-amber-400" />
              Resale Dashboard
            </h1>

            <div className="relative" ref={freshnessRef}>
              <button
                type="button"
                onClick={() => setFreshnessOpen(v => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-900/80 border border-slate-700/80 text-slate-300 hover:border-amber-500/40 cursor-pointer"
                title={PLAIN_ENGLISH_TOOLTIPS.pipeline}
              >
                <Clock className="w-3 h-3 text-amber-400" />
                <span>{PLAIN_ENGLISH_LABELS.pipeline}: {freshness.last_sync_all_at ? fmtTs(freshness.last_sync_all_at) : 'Every ' + (freshness.cron_interval_minutes || 30) + 'm'}</span>
                <Info className="w-3 h-3 text-slate-400" />
              </button>
              {freshnessOpen && (
                <div className="absolute left-0 top-full mt-1.5 w-80 p-3 rounded-xl bg-slate-950/95 border border-slate-700 shadow-2xl z-40 space-y-2 text-[11px]">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-100">{PLAIN_ENGLISH_LABELS.pipelineStatus}</span>
                    <span className="text-[10px] text-slate-400">Every {freshness.cron_interval_minutes || 30} min server-side</span>
                  </div>
                  <div className="space-y-1 text-slate-300 font-mono">
                    <div className="flex justify-between gap-2"><span className="font-sans text-slate-400">Listing Pull:</span><span>{fmtTs(freshness.last_listing_pull_at)}</span></div>
                    <div className="flex justify-between gap-2"><span className="font-sans text-slate-400">Operations Pull:</span><span>{fmtTs(freshness.last_operations_pull_at)}</span></div>
                    <div className="flex justify-between gap-2"><span className="font-sans text-slate-400">Reconcile:</span><span>{fmtTs(freshness.last_reconcile_at)}</span></div>
                    <div className="flex justify-between gap-2"><span className="font-sans text-slate-400">Attention Check:</span><span>{fmtTs(freshness.last_attention_run_at)}</span></div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              id="dash-sync-all-btn"
              onClick={handleSyncAll}
              disabled={syncingAll}
              className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 transition-all shadow-sm disabled:opacity-50 cursor-pointer"
              title="Run Listing Pull, Operations Pull, Reconcile, and Attention check in sequence"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncingAll ? 'animate-spin' : ''}`} />
              <span>{syncingAll ? 'Syncing...' : 'Sync All'}</span>
            </button>
            <button
              type="button"
              onClick={() => setReconcileOpen(true)}
              disabled={isEbaySyncing}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-all disabled:opacity-50 cursor-pointer"
              title="Compare Outpost against eBay (read-only review queue)"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-cyan-400 ${isEbaySyncing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Reconcile</span>
            </button>
            <button
              type="button"
              id="refresh-dashboard-btn"
              onClick={fetchDashboard}
              aria-label="Refresh dashboard metrics"
              className="w-8 h-8 rounded-lg border border-slate-700 flex items-center justify-center text-slate-400 hover:text-amber-400 hover:border-amber-500/40 transition-all cursor-pointer"
              title="Refresh dashboard metrics"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Non-blocking banners (degraded partial failures / sync feedback / inline error) */}
        {(error || degradedNotices.length > 0 || syncAllMsg) && (
          <div className="space-y-1.5">
            {error && (
              <div role="alert" className="px-3 py-2 rounded-lg bg-red-950/40 border border-red-800/40 text-red-300 text-xs flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />{error}</span>
                <button type="button" onClick={fetchDashboard} className="text-red-200 underline font-semibold cursor-pointer">Retry</button>
              </div>
            )}
            {degradedNotices.map(notice => (
              <div key={notice.id} role="status" className="px-3 py-1.5 rounded-lg bg-amber-950/35 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-2">
                <span>{notice.message}</span>
                <button type="button" onClick={() => clearDegradedNotice(notice.id)} aria-label="Dismiss notice" className="text-amber-300 hover:text-white cursor-pointer">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            {syncAllMsg && (
              <div
                role="status"
                className={`px-3 py-1.5 rounded-lg border text-xs flex items-center justify-between gap-2 ${
                  syncAllMsg.type === 'success'
                    ? 'bg-emerald-950/35 border-emerald-500/35 text-emerald-200'
                    : 'bg-rose-950/35 border-rose-500/35 text-rose-200'
                }`}
              >
                <span>{syncAllMsg.text}</span>
                <button type="button" onClick={() => setSyncAllMsg(null)} className="text-slate-300 hover:text-white text-xs font-semibold cursor-pointer">Dismiss</button>
              </div>
            )}
          </div>
        )}

        {/* 2. Unified Attention & Operations Bar (single canonical Attention count) */}
        <TileErrorBoundary title="Attention & Operations bar">
        <div className="rounded-xl px-3 py-2 bg-slate-900/70 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-bold text-slate-100 flex items-center gap-1.5" title={attention.basis}>
              {attention.actionableTotal > 0 ? (
                <AlertCircle className={`w-3.5 h-3.5 ${attention.critical > 0 ? 'text-red-400' : 'text-amber-400'}`} />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
              )}
              <span>Attention</span>
            </span>
            <button
              type="button"
              onClick={() => onNavigate?.('attention?severity=critical')}
              className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border cursor-pointer ${
                attention.critical > 0 ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
              }`}
              title={attention.basis}
            >
              {attention.critical} Critical
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('attention?severity=warning')}
              className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border cursor-pointer ${
                attention.warning > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
              }`}
              title={attention.basis}
            >
              {attention.warning} Warning
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('attention?severity=actionable')}
              className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border cursor-pointer ${
                attention.actionable > 0 ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
              }`}
              title={attention.basis}
            >
              {attention.actionable} Actionable
            </button>
            <button
              type="button"
              onClick={handleRunAttentionFromDashboard}
              disabled={runningAttention}
              className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${runningAttention ? 'animate-spin' : ''}`} />
              <span>{runningAttention ? 'Checking...' : 'Check'}</span>
            </button>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('attention')}
                className="text-[11px] font-semibold text-amber-300 hover:text-amber-200 inline-flex items-center gap-0.5 cursor-pointer"
              >
                <span>{attention.actionableTotal > 0 ? 'Fix now' : 'Open Queue'}</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=shipping')}
              className="px-2 py-1 rounded-lg bg-slate-950/70 hover:bg-slate-800 border border-slate-800 text-slate-200 font-semibold cursor-pointer"
            >
              Needs to Ship: <span className="font-mono text-white">{oc.needs_to_ship ?? 0}</span>
              {(oc.ship_overdue || 0) > 0 && <span className="ml-1 text-red-300">({oc.ship_overdue} overdue)</span>}
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=returns')}
              className="px-2 py-1 rounded-lg bg-slate-950/70 hover:bg-slate-800 border border-slate-800 text-slate-200 font-semibold cursor-pointer"
            >
              Open Cases: <span className="font-mono text-white">{oc.open_cases ?? 0}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=fees')}
              title={PLAIN_ENGLISH_TOOLTIPS.feeDrift}
              className="px-2 py-1 rounded-lg bg-slate-950/70 hover:bg-slate-800 border border-slate-800 text-slate-200 font-semibold cursor-pointer"
            >
              {PLAIN_ENGLISH_LABELS.feeDrift}: <span className="font-mono text-amber-300">{oc.fee_drift_sales ?? 0}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=fees')}
              className="px-2 py-1 rounded-lg bg-slate-950/70 hover:bg-slate-800 border border-slate-800 text-slate-200 font-semibold cursor-pointer"
            >
              eBay Funds: <span className="font-mono text-emerald-300">{fmtCurrency(funds?.available_funds ?? 0)}</span>
            </button>
          </div>
        </div>
        </TileErrorBoundary>

        {/* 3. Single 6-Card Portfolio KPI Row (zero duplicate KPIs elsewhere on Dashboard) */}
        <TileErrorBoundary title="Portfolio KPIs">
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-2.5">
          {/* Active Stock Cost */}
          <div className="glass-card rounded-xl p-[var(--card-p)] border border-blue-500/20">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-blue-400 uppercase tracking-wider">Active Stock Cost</span>
              <DollarSign className="w-3.5 h-3.5 text-blue-400" />
            </div>
            <p className="text-lg font-black text-white mt-1 font-mono">{fmtCurrency(portfolio.cost)}</p>
            <p className="text-[10px] text-slate-400 mt-0.5 truncate" title={PLAIN_ENGLISH_TOOLTIPS.cogs}>
              {portfolio.costBasis} · Idle {fmtCurrency(inv.available_capital)}
            </p>
          </div>

          {/* Listed Asking Value */}
          <div className="glass-card rounded-xl p-[var(--card-p)] border border-amber-500/20">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-amber-400 uppercase tracking-wider">Listed Asking Value</span>
              <Tag className="w-3.5 h-3.5 text-amber-400" />
            </div>
            <p className="text-lg font-black text-amber-300 mt-1 font-mono">{fmtCurrency(portfolio.listValue)}</p>
            <p className="text-[10px] text-slate-400 mt-0.5 truncate">
              {portfolio.listValueBasis} · Est. +{fmtCurrency(inv.unrealized_profit)}
            </p>
          </div>

          {/* Realized Net Profit */}
          <div className="glass-card rounded-xl p-[var(--card-p)] border border-emerald-500/20">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider">Realized Net Profit</span>
              <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
            </div>
            <p className={`text-lg font-black mt-1 font-mono ${totalNetProfit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
              {totalNetProfit >= 0 ? '+' : ''}{fmtCurrency(totalNetProfit)}
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5">
              {sales.total_sales || 0} sold {(sales.total_sales || 0) === 1 ? 'item' : 'items'}
            </p>
          </div>

          {/* Return on Sold Cost */}
          <div className="glass-card rounded-xl p-[var(--card-p)] border border-cyan-500/20" title={PLAIN_ENGLISH_TOOLTIPS.blendedRoi}>
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-cyan-400 uppercase tracking-wider">{PLAIN_ENGLISH_LABELS.blendedRoi}</span>
              <BarChart2 className="w-3.5 h-3.5 text-cyan-400" />
            </div>
            <p className={`text-lg font-black mt-1 font-mono ${blendedRoi >= 0 ? 'text-cyan-300' : 'text-red-400'}`}>
              {fmtPct(blendedRoi)}
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5">Avg turn: {avgDaysToSell} days</p>
          </div>

          {/* Listed Coverage (merges canonical eBay ID parity basis inline) */}
          <div className="glass-card rounded-xl p-[var(--card-p)] border border-purple-500/20" data-testid="dashboard-listed-counts">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-purple-400 uppercase tracking-wider">Listed Coverage</span>
              <Gavel className="w-3.5 h-3.5 text-purple-400" />
            </div>
            <p className="text-lg font-black text-purple-300 mt-1 font-mono">
              {listedItemsCount} <span className="text-xs font-normal text-slate-400">/ {activeCount} ({fmtPct(listingCoveragePct)})</span>
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5 truncate">
              {listedCounts
                ? `${listedCounts.listed_with_ebay_id ?? 0} w/ eBay ID, ${listedCounts.listed_without_ebay_id ?? 0} w/o`
                : 'Active for sale'}
            </p>
          </div>

          {/* Aging >30d (single render site for aging_candidates_count + single Reprice trigger) */}
          <div className={`glass-card rounded-xl p-[var(--card-p)] border ${aging.candidatesCount > 0 ? 'border-amber-500/35 bg-amber-500/[0.04]' : 'border-slate-800'}`}>
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-bold text-slate-200 uppercase tracking-wider">Aging &gt;30d</span>
              <button
                type="button"
                id="dash-reprice-btn"
                onClick={() => setRepriceModalOpen(true)}
                className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 cursor-pointer"
                title="Open Reprice & Markdown tool"
              >
                Reprice
              </button>
            </div>
            <p className={`text-lg font-black mt-1 font-mono ${aging.candidatesCount > 0 ? 'text-amber-400' : 'text-slate-300'}`}>
              {aging.candidatesCount}{' '}
              <span className="text-xs font-normal text-slate-400">
                {aging.candidatesCount === 1 ? 'item' : 'items'}
              </span>
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5 truncate" title={aging.basis}>
              {aging.clearanceCount > 0 ? (
                <span className="text-red-300 font-semibold">{aging.clearanceCount} {PLAIN_ENGLISH_LABELS.liquidation}</span>
              ) : (
                `${aging.freshCount} fresh (0-30d)`
              )}
            </p>
          </div>
        </div>
        </TileErrorBoundary>

        {/* 4. Compact 2-Column Action Focus Row */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {/* Left: Unlisted Stock to List (top 3 items) */}
          <TileErrorBoundary title="Unlisted Stock to List">
          <div className="glass-card rounded-xl p-3.5 border border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-xs font-black uppercase tracking-wider text-blue-300 flex items-center gap-1.5">
                  <Package className="w-3.5 h-3.5" />
                  Unlisted Stock to List
                </h2>
                <p className="text-[11px] text-slate-400">
                  {inv.available_items > 0
                    ? `${inv.available_items} ${inv.available_items === 1 ? 'item' : 'items'} waiting (${fmtCurrency(inv.available_capital)} idle)`
                    : 'All available inventory is actively listed'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter?.('Available');
                  onNavigate?.('inventory');
                }}
                className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-blue-200 border border-slate-700 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <span>View all</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            {unlistedQueue.length === 0 ? (
              <p className="text-xs text-slate-400 py-4 text-center bg-slate-950/40 rounded-lg border border-slate-800/60">
                Zero backlog: all available stock is listed.
              </p>
            ) : (
              <div className="space-y-1.5">
                {unlistedQueue.slice(0, 3).map(item => (
                  <div key={item.id} className="px-2.5 py-2 rounded-lg bg-slate-950/50 border border-slate-800/80 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-100 truncate">{item.item_name}</p>
                      <p className="text-[10.5px] text-slate-400 font-mono truncate">
                        {item.sku || 'No SKU'} · {item.status || 'Available'} · Created {item.created_at ? formatEasternDate(item.created_at) : 'unknown'} · Source {item.source || 'Unknown'}
                      </p>
                      <p className="text-[10.5px] text-slate-400 font-mono truncate">
                        {item.category || 'General'} · Cost {fmtCurrency(item.true_total_cost)} · {PLAIN_ENGLISH_LABELS.breakEvenFloor} {fmtCurrency(item.min_sell_price)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSearch?.(item.sku || item.item_name);
                        setStatusFilter?.('Available');
                        onNavigate?.('inventory');
                      }}
                      className="px-2 py-1 rounded-md text-[11px] font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 whitespace-nowrap cursor-pointer"
                    >
                      Fix now
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          </TileErrorBoundary>

          {/* Right: Photo Link & Listing Quality Health (strictly separates link/match vs <4 photo count gaps) */}
          <TileErrorBoundary title="Photo & Listing Quality Health">
          <div className="glass-card rounded-xl p-3.5 border border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-xs font-black uppercase tracking-wider text-cyan-300">
                  Photo &amp; Listing Quality Health
                </h2>
                <p className="text-[11px] text-slate-400">
                  Link/match checks ({photoHealth.linkBasis}) shown separately from photo-count gaps ({photoHealth.countBasis})
                </p>
              </div>
              <button
                type="button"
                onClick={handleCheckPhotosBatch}
                disabled={checkingPhotosBatch}
                className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-200 border border-slate-700 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-3 h-3 ${checkingPhotosBatch ? 'animate-spin' : ''}`} />
                <span>{checkingPhotosBatch ? 'Checking...' : 'Check Batch (Max 10)'}</span>
              </button>
            </div>

            {photoBatchMsg && (
              <div className={`text-[11px] px-2.5 py-1 rounded-lg border ${
                photoBatchMsg.type === 'error'
                  ? 'bg-red-500/10 border-red-500/35 text-red-200'
                  : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
              }`}>
                {photoBatchMsg.text}
              </div>
            )}

            <div className="space-y-1.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-400 font-semibold mr-1" title={PLAIN_ENGLISH_TOOLTIPS.photoLinkChecks}>
                  {PLAIN_ENGLISH_LABELS.photoLinkChecks}:
                </span>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?rule=photo_url_broken')}
                  className={`px-2 py-0.5 rounded-full font-mono border cursor-pointer ${
                    photoHealth.broken > 0 ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-slate-900 text-slate-300 border-slate-700'
                  }`}
                >
                  {photoHealth.broken} broken
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?rule=photo_ebay_parity_drift')}
                  title={PLAIN_ENGLISH_TOOLTIPS.parityDrift}
                  className="px-2 py-0.5 rounded-full font-mono bg-cyan-500/15 text-cyan-200 border border-cyan-500/35 cursor-pointer"
                >
                  {photoHealth.parityDrift} {PLAIN_ENGLISH_LABELS.parityDrift.toLowerCase()}
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?rule=photo_hologram_mismatch')}
                  className={`px-2 py-0.5 rounded-full font-mono border cursor-pointer ${
                    photoHealth.mismatchFlagged > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-900 text-slate-300 border-slate-700'
                  }`}
                >
                  {photoHealth.mismatchFlagged} mismatch
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?rule=photo_duplicate_across_items')}
                  className="px-2 py-0.5 rounded-full font-mono bg-slate-900 text-slate-300 border border-slate-700 cursor-pointer"
                >
                  {photoHealth.duplicateGroups} duplicates
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-800/70">
                <span className="text-slate-400 font-semibold mr-1" title={PLAIN_ENGLISH_TOOLTIPS.qualityScore}>
                  Listing Quality:
                </span>
                <button
                  type="button"
                  onClick={() => { setDataHealthFilter?.('All'); onNavigate?.('inventory'); }}
                  className="px-2 py-0.5 rounded-full font-mono bg-slate-900 text-cyan-300 border border-slate-700 cursor-pointer"
                >
                  Avg {formatQualityScore(quality.avgScore)}
                </button>
                <button
                  type="button"
                  onClick={() => { setDataHealthFilter?.('completeness_poor'); onNavigate?.('inventory'); }}
                  className={`px-2 py-0.5 rounded-full font-mono border cursor-pointer ${
                    quality.poorCount > 0 ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-slate-900 text-slate-300 border-slate-700'
                  }`}
                >
                  {quality.poorCount} Poor (&lt;60)
                </button>
                <button
                  type="button"
                  onClick={() => { setDataHealthFilter?.('completeness_needs_work'); onNavigate?.('inventory'); }}
                  className="px-2 py-0.5 rounded-full font-mono bg-slate-900 text-amber-200 border border-slate-700 cursor-pointer"
                >
                  {quality.needsWorkCount} Needs Work (60-74)
                </button>
                <button
                  type="button"
                  onClick={() => { setDataHealthFilter?.('missing_photo'); onNavigate?.('inventory'); }}
                  title={PLAIN_ENGLISH_TOOLTIPS.photoCountGaps}
                  className={`px-2 py-0.5 rounded-full font-mono border cursor-pointer ${
                    photoHealth.lowOrMissingPhotoCount > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-900 text-slate-300 border-slate-700'
                  }`}
                >
                  {photoHealth.lowOrMissingPhotoCount} {PLAIN_ENGLISH_LABELS.photoCountGaps}
                </button>
              </div>
            </div>
          </div>
          </TileErrorBoundary>
        </div>

        {/* 5. Ultra-compact 1-line cached Listing Traffic Summary (0 live eBay calls on load) */}
        <TileErrorBoundary title="Traffic summary">
        {data?.traffic_summary && data.traffic_summary.tracked_listings > 0 && (() => {
          const ts = data.traffic_summary;
          const lastCheckedLabel = ts.last_fetched_at
            ? `${formatEasternDateTime(ts.last_fetched_at)} (${ts.is_fresh ? 'Fresh' : 'Stale'})`
            : 'Not checked yet';
          return (
            <div
              data-testid="dashboard-traffic-summary"
              className="rounded-lg px-3 py-1.5 bg-slate-900/60 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px]"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-slate-300">
                <span className="font-bold text-slate-100">Traffic (30d saved):</span>
                <span className="font-mono text-sky-300"><strong className="text-white">{(ts.total_page_views_30d || 0).toLocaleString()}</strong> views</span>
                <span className="font-mono text-amber-300"><strong className="text-white">{(ts.total_impressions_30d || 0).toLocaleString()}</strong> search appearances</span>
                <span className="text-slate-400">Checked: <strong className={ts.is_fresh ? 'text-emerald-300' : 'text-amber-300'}>{lastCheckedLabel}</strong></span>
                <span className="text-slate-400 hidden xl:inline">{ts.reporting_delay_note || 'eBay updates traffic numbers about one day behind.'}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter?.('Listed');
                  onNavigate?.('inventory');
                }}
                className="font-semibold text-amber-400 hover:text-amber-300 inline-flex items-center gap-1 cursor-pointer"
              >
                <span>Open Listed Items</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          );
        })()}
        </TileErrorBoundary>
      </section>

      {/* Screen 2: Secondary Reports (cleanly separated tabbed container) */}
      <TileErrorBoundary title="Secondary Reports">
      <section
        data-testid="dashboard-secondary-reports"
        className="pt-2 border-t border-slate-800/80 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-black uppercase tracking-wider text-slate-300">Secondary Reports</h2>
            <span className="text-[11px] text-slate-400">Detailed breakdowns &amp; activity logs</span>
          </div>
          <div className="flex flex-wrap items-center gap-1 bg-slate-950/80 p-0.5 rounded-lg border border-slate-800 text-[11px]">
            {REPORT_TABS.map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveReportTab(tab.id)}
                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  activeReportTab === tab.id
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {tab.label}
                {tab.id === 'store_reports' && storeReports.length > 0 && (
                  <span className="ml-1 px-1 rounded bg-slate-800 text-cyan-200 font-mono text-[10px]">
                    {storeReports.length}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Tab 1: Monthly Sales & Category Allocation */}
        {activeReportTab === 'monthly_categories' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="lg:col-span-2 glass-card rounded-xl p-4 border border-slate-800 flex flex-col justify-between">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                    <TrendingUp className="w-3.5 h-3.5 text-amber-400" />
                    Monthly Realized Performance
                  </h3>
                  <p className="text-[11px] text-slate-400">Gross revenue vs realized net profit by month</p>
                </div>
                <div className="flex items-center gap-3 text-[10.5px] text-slate-400">
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-purple-500/80" />Gross</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-emerald-500" />Net Profit</span>
                </div>
              </div>
              {monthlyTrend.length === 0 ? (
                <div className="h-36 flex items-center justify-center text-xs text-slate-400">No historical monthly sales logged yet.</div>
              ) : (
                <div className="h-40 flex items-end gap-3 pt-4 pb-1 px-2 overflow-x-auto">
                  {monthlyTrend.map((m, idx) => {
                    const monthStr = String(m?.month || '');
                    const grossVol = Number(m?.gross_volume) || 0;
                    const netProf = Number(m?.net_profit) || 0;
                    const grossHeight = Math.max(8, Math.min(100, (grossVol / maxMonthlyGross) * 100));
                    const profitHeight = Math.max(4, Math.min(100, (Math.max(0, netProf) / maxMonthlyGross) * 100));
                    return (
                      <div key={monthStr || idx} className="flex-1 min-w-[44px] flex flex-col items-center gap-1">
                        <div className="w-full flex items-end justify-center gap-1 h-28">
                          <div style={{ height: `${grossHeight}%` }} className="w-3 rounded-t bg-purple-500/60" title={`Gross: ${fmtCurrency(grossVol)}`} />
                          <div style={{ height: `${profitHeight}%` }} className={`w-3 rounded-t ${netProf >= 0 ? 'bg-emerald-500' : 'bg-red-500'}`} title={`Profit: ${fmtCurrency(netProf)}`} />
                        </div>
                        <span className="text-[10px] text-slate-400 font-mono">{monthStr.length >= 7 ? `${monthStr.slice(5)}/${monthStr.slice(2, 4)}` : (monthStr || 'N/A')}</span>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="mt-2 pt-2 border-t border-slate-800/60 flex items-center justify-between text-[11px] text-slate-400">
                <span>Lifetime Gross Sales: <strong className="text-slate-200">{fmtCurrency(sales.total_gross_sales)}</strong></span>
                <span>Platform Fees Paid: <strong className="text-red-300">-{fmtCurrency(sales.total_platform_fees)}</strong></span>
              </div>
            </div>

            <div className="glass-card rounded-xl p-4 border border-slate-800 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-amber-400" />
                    Stock Cost by Category
                  </h3>
                  <span className="text-[11px] text-slate-400">{categories.length} {categories.length === 1 ? 'category' : 'categories'}</span>
                </div>
                {(() => {
                  const visibleCategories = categories.filter(c => {
                    const label = String(c?.category || '').trim();
                    const cap = Number(c?.capital_tied_up) || 0;
                    if (!label && cap <= 0) return false;
                    if (label === 'Uncategorized' && cap <= 0) return false;
                    return true;
                  });
                  if (visibleCategories.length === 0) {
                    return <div className="h-36 flex items-center justify-center text-xs text-slate-400">No active categories.</div>;
                  }
                  return (
                    <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                      {visibleCategories.map(c => {
                        const catLabel = String(c.category || '').trim() || 'Uncategorized';
                        const pct = inv.capital_tied_up > 0 ? (c.capital_tied_up / inv.capital_tied_up) * 100 : 0;
                        return (
                          <div key={catLabel} className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-slate-200 font-medium truncate">{catLabel}</span>
                              <span className="text-slate-300 font-mono">
                                {fmtCurrency(c.capital_tied_up)} <span className="text-slate-400">({c.item_count} {c.item_count === 1 ? 'item' : 'items'})</span>
                              </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                              <div style={{ width: `${Math.min(100, pct)}%` }} className="h-full rounded-full bg-gradient-to-r from-amber-500 to-amber-300" />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Non-Vine Cash Flow */}
        {activeReportTab === 'non_vine' && (
          <NonVinePnlCard initialSummary={data?.non_vine_pnl} />
        )}

        {/* Tab 3: Store Reports */}
        {activeReportTab === 'store_reports' && (
          <div data-testid="store-reports-section" className="glass-card rounded-xl p-4 border border-slate-800 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold text-cyan-300 uppercase tracking-wider">Store reports</h3>
                <p className="text-[11px] text-slate-400">Standing aging, listing specifics, and pricing reports outside your Attention badge.</p>
              </div>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-cyan-500/10 text-cyan-200 border border-cyan-500/30">
                {storeReports.length} report{storeReports.length === 1 ? '' : 's'}
              </span>
            </div>
            {storeReports.length === 0 ? (
              <p className="text-xs text-slate-400 py-4 text-center">No standing store reports right now.</p>
            ) : (
              <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/50">
                {storeReports.map(report => {
                  const ev = report?.evidence || {};
                  const count = Array.isArray(ev.items) ? ev.items.length : (ev.count ?? 1);
                  const basis = report.report_basis || ev.clears_when || '';
                  return (
                    <div key={report.id} data-store-report-rule={report.rule} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-100">{report.title}</span>
                          <span className="px-1.5 rounded-full text-[10px] font-mono bg-slate-800 text-cyan-200 border border-slate-700">{count}</span>
                        </div>
                        {basis && <p className="text-[11px] text-slate-400">{basis}</p>}
                      </div>
                      <button
                        type="button"
                        onClick={() => openReportItems(report)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Fix now</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 4: Channels & Authentication */}
        {activeReportTab === 'channels_auth' && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="glass-card rounded-xl p-4 border border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-blue-400" />
                  Authentication Mix
                </h3>
                <span className="text-[11px] text-slate-400">{authenticators.length} {authenticators.length === 1 ? 'entity' : 'entities'}</span>
              </div>
              {authenticators.length === 0 ? (
                <p className="text-xs text-slate-400 py-4 text-center">No authentication data recorded.</p>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {authenticators.map(a => (
                    <div key={a.authenticator} className="rounded-lg p-2 bg-slate-950/60 border border-slate-800">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-200 truncate">{a.authenticator}</span>
                        <span className="text-[10px] font-mono text-blue-300">{a.count} pcs</span>
                      </div>
                      <p className="text-[10px] text-slate-400 mt-0.5">Cost: {fmtCurrency(a.capital_tied_up)}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="glass-card rounded-xl p-4 border border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                  <ShoppingBag className="w-3.5 h-3.5 text-emerald-400" />
                  Sales Channels
                </h3>
                <span className="text-[11px] text-slate-400">{platformStats.length} channels</span>
              </div>
              {data?.channels_summary && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                  <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800">
                    <div className="text-slate-400">eBay Active</div>
                    <div className="font-mono font-bold text-emerald-300">{data.channels_summary.ebay_active ?? 0}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-950/70 border border-sky-500/25">
                    <div className="text-slate-400">FB Active</div>
                    <div className="font-mono font-bold text-sky-300">{data.channels_summary.fb_active ?? 0}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800">
                    <div className="text-slate-400">Facebook Drafts</div>
                    <div className="font-mono font-bold text-slate-200">{data.channels_summary.fb_draft ?? 0}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-950/70 border border-amber-500/25">
                    <div className="text-slate-400">Cross-Listed</div>
                    <div className="font-mono font-bold text-amber-300">{data.channels_summary.cross_listed ?? 0}</div>
                  </div>
                </div>
              )}
              <div className="space-y-1.5">
                {platformStats.length === 0 ? (
                  <p className="text-xs text-slate-400 py-3 text-center">No platform sales logged yet.</p>
                ) : (
                  platformStats.map(p => (
                    <div key={p.platform} className="rounded-lg p-2.5 bg-slate-950/60 border border-slate-800 flex items-center justify-between text-xs">
                      <div>
                        <span className="font-bold text-amber-300">{p.platform}</span>
                        <span className="text-[10.5px] text-slate-400 ml-2">{p.sales_count} {p.sales_count === 1 ? 'sale' : 'sales'}</span>
                      </div>
                      <div className="text-right font-mono">
                        <span className="text-slate-200 font-bold">{fmtCurrency(p.gross_volume)}</span>
                        <span className="text-emerald-400 text-[10.5px] ml-2">+{fmtCurrency(p.net_profit)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* Tab 5: Profitability Attribution */}
        {activeReportTab === 'profitability' && (
          <div className="glass-card rounded-xl p-4 border border-slate-800 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-100">Profitability by Segment &amp; Sell-Through</h3>
              <div className="flex items-center gap-1 bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-[11px]">
                {[
                  { id: 'by_category', label: 'By Category' },
                  { id: 'by_authenticator', label: 'By Authenticator' },
                  { id: 'by_source_vendor', label: 'By Source' }
                ].map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setAttrTab(tab.id)}
                    className={`px-2 py-1 rounded-md font-semibold cursor-pointer ${
                      attrTab === tab.id ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
            {(attribution[attrTab] || []).length === 0 ? (
              <p className="text-xs text-slate-400 py-4 text-center">No attribution data yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400">
                      <th className="py-1.5 pr-3">Segment</th>
                      <th className="py-1.5 px-2 text-right">Items</th>
                      <th className="py-1.5 px-2 text-right">Sold</th>
                      <th className="py-1.5 px-2 text-right">Sell-Through</th>
                      <th className="py-1.5 px-2 text-right">Net Profit</th>
                      <th className="py-1.5 px-2 text-right" title={PLAIN_ENGLISH_TOOLTIPS.blendedRoi}>{PLAIN_ENGLISH_LABELS.blendedRoi}</th>
                      <th className="py-1.5 pl-2 text-right">Avg Days</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {(attribution[attrTab] || []).map(row => (
                      <tr key={row.label} className="hover:bg-slate-900/40">
                        <td className="py-1.5 pr-3 font-semibold text-slate-200">{row.label}</td>
                        <td className="py-1.5 px-2 text-right font-mono text-slate-300">{row.item_count}</td>
                        <td className="py-1.5 px-2 text-right font-mono text-slate-300">{row.sold_count}</td>
                        <td className="py-1.5 px-2 text-right font-mono text-cyan-300">{Number(row.sell_through_rate || 0).toFixed(1)}%</td>
                        <td className={`py-1.5 px-2 text-right font-mono font-bold ${row.net_profit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{fmtCurrency(row.net_profit)}</td>
                        <td className="py-1.5 px-2 text-right font-mono text-amber-300">{(Number(row.blended_roi || 0) * 100).toFixed(1)}%</td>
                        <td className="py-1.5 pl-2 text-right font-mono text-slate-400">{row.avg_days_to_sell}d</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Tab 6: Recent Activity (Market Alerts + Recent Sales + Latest Intake + Aging Breakdown) */}
        {activeReportTab === 'activity' && (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="h-80">
              <MarketAlertsPanel />
            </div>

            <div className="glass-card rounded-xl p-3.5 border border-slate-800 h-80 overflow-y-auto space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-100">Recent Closed Sales</h3>
                {onNavigate && (
                  <button type="button" onClick={() => onNavigate('sales')} className="text-[11px] text-amber-400 hover:text-amber-300 font-semibold cursor-pointer">
                    Sales Log ({sales.total_sales})
                  </button>
                )}
              </div>
              {recentSales.length === 0 ? (
                <p className="text-xs text-slate-400 py-8 text-center">No sales logged yet.</p>
              ) : (
                recentSales.map(s => (
                  <div key={s.id} className="p-2 rounded-lg bg-slate-950/40 border border-slate-800/60 flex items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-200 truncate">{s.item_name}</p>
                      <p className="text-[10px] text-slate-400">{formatEasternDate(s.sale_date)} · {s.platform}</p>
                    </div>
                    <div className="text-right font-mono flex-shrink-0">
                      <span className="font-bold text-slate-200">{fmtCurrency(s.gross_sale_price)}</span>
                      <p className="text-[10px] text-emerald-400">+{fmtCurrency(s.net_profit)}</p>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="glass-card rounded-xl p-3.5 border border-slate-800 h-80 overflow-y-auto space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1">
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  Latest Intake &amp; Oldest Listed
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter?.('');
                    onNavigate?.('inventory');
                  }}
                  className="text-[11px] text-amber-400 hover:text-amber-300 font-semibold cursor-pointer"
                >
                  Inventory
                </button>
              </div>
              {stagnantListings.slice(0, 3).map(item => (
                <div key={item.id} className="p-2 rounded-lg bg-slate-950/50 border border-slate-800/70 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="font-semibold text-slate-200 truncate">{item.item_name}</span>
                      {item.reprice_locked ? <Lock className="w-3 h-3 text-amber-400 flex-shrink-0" /> : null}
                    </div>
                    <p className="text-[10px] text-slate-400 font-mono">{item.days_listed}d · {PLAIN_ENGLISH_LABELS.breakEvenFloor} {fmtCurrency(item.min_sell_price)}</p>
                  </div>
                  <span className="font-mono font-bold text-slate-200 flex-shrink-0">{fmtCurrency(item.current_list_price)}</span>
                </div>
              ))}
              {recentAcquisitions.slice(0, 3).map(acq => (
                <button
                  key={acq.id}
                  type="button"
                  onClick={() => {
                    setStatusFilter?.('');
                    setSearch?.(acq.item_name || '');
                    onNavigate?.('inventory');
                  }}
                  className="w-full p-2 rounded-lg bg-slate-900/60 hover:bg-slate-900 border border-slate-800 text-left flex items-center justify-between gap-2 text-xs cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-200 truncate">{acq.item_name}</p>
                    <p className="text-[10px] text-slate-400">{acq.status || 'Available'} · {acq.category || 'Uncategorized'}</p>
                  </div>
                  <span className="font-mono font-bold text-slate-200 flex-shrink-0">{fmtCurrency(acq.true_total_cost ?? acq.unit_price ?? 0)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
      </TileErrorBoundary>

      <AgingMarkdownModal
        isOpen={repriceModalOpen}
        onClose={() => setRepriceModalOpen(false)}
        onApplied={() => fetchDashboard()}
      />
      <ReconcileQueueModal
        isOpen={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        onApplied={() => fetchDashboard()}
      />
    </div>
  );
}
