import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  DollarSign, TrendingUp, Package, Gavel, Clock, BarChart2,
  RefreshCw, Loader2, AlertCircle,
  ShieldCheck, ShoppingBag, Layers, Tag, ArrowRight,
  TrendingDown, Sparkles, Plus, Lock, CheckCircle2
} from 'lucide-react';
import { getDashboard, runAttentionDetection, getOperationsSummary, verifyPhotosBatch, syncAllPipelines } from '../utils/auctionApi';
import { fmtCurrency, fmtPct } from '../utils/formulaPreview';
import { formatEasternDate, formatEasternDateTime } from '../utils/dateFormat';
import { MarketAlertsPanel } from './dashboard/MarketAlertsPanel';
import { AgingMarkdownModal } from './inventory/AgingMarkdownModal';
import { NonVinePnlCard } from './dashboard/NonVinePnlCard';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';
import { ListedCountsBadge } from './ui/ListedCountsBadge';
import { useInventory } from '../context/InventoryContext';

export function DashboardView({ onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [repriceModalOpen, setRepriceModalOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [attrTab, setAttrTab] = useState('by_category');
  const fetchRequestIdRef = useRef(0);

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

  const loadOpsSummary = useCallback(async () => {
    const reqId = ++opsReqIdRef.current;
    try {
      const res = await getOperationsSummary();
      if (reqId === opsReqIdRef.current) setOpsSummary(res);
    } catch (_) {
      // Non-fatal: dashboard remains usable
    }
  }, []);

  useEffect(() => {
    loadOpsSummary();
  }, [loadOpsSummary]);

  const handleRunAttentionFromDashboard = async () => {
    setRunningAttention(true);
    try {
      await runAttentionDetection({ mode: 'full' });
      await refreshAttentionSummary?.();
    } catch (e) {
      setError(e?.message || 'Attention detection failed.');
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
        text: `Checked ${res?.checked ?? 0} item(s): ${res?.broken_found ?? 0} broken (${res?.subrequest_count ?? 0}/${res?.subrequest_ceiling ?? 25} subrequests).`
      });
      await refreshPhotoSummary?.();
      await refreshAttentionSummary?.();
    } catch (e) {
      setPhotoBatchMsg({ type: 'error', text: e?.message || 'Batch photo health check failed.' });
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

  const onTriggerEbaySync = () => {
    setReconcileOpen(true);
  };

  const handleSyncAll = async () => {
    setSyncingAll(true);
    setSyncAllMsg(null);
    try {
      const res = await syncAllPipelines();
      const s = res?.steps || {};
      setSyncAllMsg({
        type: res?.status === 'failed' ? 'error' : 'success',
        text: `Sync All (${res?.status || 'success'}): Listings ${s.listing_pull?.status || 'ok'}, Ops ${s.operations_pull?.status || 'ok'}, Reconcile ${s.reconcile?.status || 'ok'}, Attention ${s.attention?.status || 'ok'} (${res?.total_subrequests ?? 0}/${res?.subrequest_ceiling ?? 50} subrequests).`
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
        <p className="text-sm font-semibold text-slate-300">Loading Portfolio Analytics...</p>
        <p className="text-xs text-slate-500 mt-1">Aggregating inventory capital and sales velocity</p>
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
          onClick={fetchDashboard}
          className="flex items-center gap-2 px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl text-xs transition-colors"
        >
          <RefreshCw className="w-4 h-4" />
          Retry Connection
        </button>
      </div>
    );
  }

  const inv = data?.inventory || {};
  const sales = data?.sales || {};
  const agingSummary = data?.aging_summary || {
    fresh_count: 0,
    decay_10_count: 0,
    decay_20_count: 0,
    liquidation_count: 0,
    locked_count: 0,
    aging_candidates_count: 0
  };
  const stagnantListings = data?.stagnant_listings || [];
  const unlistedQueue = data?.unlisted_queue || [];
  const categories = data?.categories || [];
  const authenticators = data?.authenticators || [];
  const platformStats = data?.platforms || [];
  const monthlyTrend = data?.monthly_trend || [];
  const recentSales = data?.recent_sales || [];
  const recentAcquisitions = data?.recent_acquisitions || [];
  const attribution = data?.attribution || { by_category: [], by_authenticator: [], by_source_vendor: [] };

  const activeCount = (inv.available_items || 0) + (inv.listed_items || 0);
  const listingCoveragePct = activeCount > 0 ? (inv.listed_items || 0) / activeCount : 0;
  const maxMonthlyGross = Math.max(...monthlyTrend.map(m => m.gross_volume || 0), 100);

  return (
    <div className="w-full flex-1 min-h-0 overflow-y-auto space-y-6 pb-8 pr-1">
      {/* 1. Top Header & Operational Command Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-white flex items-center gap-2">
            <BarChart2 className="w-6 h-6 text-amber-400" />
            Executive Resale Dashboard
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Portfolio Valuation, Inventory Velocity &amp; Operational Action Queue
          </p>
        </div>

        {/* Quick Action Hub */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Reprice Engine Trigger with Aging Count Pill */}
          <button
            id="dash-reprice-btn"
            onClick={() => setRepriceModalOpen(true)}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all shadow-sm ${
              agingSummary.aging_candidates_count > 0
                ? 'bg-amber-500 text-slate-950 hover:bg-amber-400 animate-pulse'
                : 'bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 border border-amber-500/30'
            }`}
            title="Launch Automated Repricing & Aging Decay Engine"
          >
            <TrendingDown className="w-4 h-4 flex-shrink-0" />
            <span>Reprice Engine</span>
            {agingSummary.aging_candidates_count > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-black bg-slate-950 text-amber-300 ml-0.5">
                {agingSummary.aging_candidates_count}
              </span>
            )}
          </button>

          {/* Unlisted Queue Trigger */}
          {inv.available_items > 0 && (
            <button
              onClick={() => {
                if (setStatusFilter) setStatusFilter('Available');
                if (onNavigate) onNavigate('inventory');
              }}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-blue-500/10 hover:bg-blue-500/20 text-blue-300 border border-blue-500/30 flex items-center gap-1.5 transition-all"
              title="View items in intake waiting to be listed"
            >
              <Package className="w-4 h-4 text-blue-400" />
              <span>Unlisted Stock ({inv.available_items})</span>
            </button>
          )}

          {/* Sync All 4-Step Pipeline */}
          <button
            id="dash-sync-all-btn"
            onClick={handleSyncAll}
            disabled={syncingAll}
            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35 flex items-center gap-1.5 transition-all disabled:opacity-50 cursor-pointer"
            title="Run Listing Pull, Operations Pull, Reconcile, and Attention Detection in sequence"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-amber-400 ${syncingAll ? 'animate-spin' : ''}`} />
            <span>{syncingAll ? 'Syncing All...' : 'Sync All'}</span>
          </button>

          {/* Reconcile Outpost vs eBay */}
          <button
            onClick={onTriggerEbaySync}
            disabled={isEbaySyncing}
            className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-all disabled:opacity-50"
            title="Reconcile Outpost vs eBay (read-only compare & review queue)"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-cyan-400 ${isEbaySyncing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Reconcile</span>
          </button>

          {/* All Sales Shortcut */}
          {onNavigate && (
            <button
              onClick={() => onNavigate('sales')}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 transition-all"
              title="Open Sales Log & Closed Transactions"
            >
              <ShoppingBag className="w-3.5 h-3.5 text-emerald-400" />
              <span className="hidden sm:inline">Sales Log</span>
            </button>
          )}

          {/* Refresh Dashboard Button */}
          <button
            type="button"
            id="refresh-dashboard-btn"
            onClick={fetchDashboard}
            aria-label="Refresh dashboard metrics"
            className="w-10 h-10 sm:w-9 sm:h-9 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 rounded-xl border border-slate-700 flex items-center justify-center text-slate-400 hover:text-amber-400 hover:border-amber-500/40 transition-all cursor-pointer"
            title="Refresh dashboard metrics"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-950/40 border border-red-800/40 text-red-400 text-sm flex gap-2">
          <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
          {error}
        </div>
      )}

      {syncAllMsg && (
        <div
          role="status"
          className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
            syncAllMsg.type === 'success'
              ? 'bg-emerald-950/35 border-emerald-500/35 text-emerald-200'
              : 'bg-rose-950/35 border-rose-500/35 text-rose-200'
          }`}
        >
          <span>{syncAllMsg.text}</span>
          <button
            type="button"
            onClick={() => setSyncAllMsg(null)}
            className="text-slate-400 hover:text-white text-xs font-semibold cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 1a. Pipeline Freshness & Server-Side Cron Strip */}
      {(() => {
        const f = data?.freshness || {};
        const fmtTs = (ts) => (ts ? formatEasternDateTime(ts) : 'Not yet run');
        return (
          <div className="rounded-2xl p-3.5 bg-slate-900/60 border border-slate-800 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200 flex-wrap">
                <Clock className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                <span>Sync &amp; Pipeline Freshness</span>
                {f.last_sync_all_at && (
                  <span className="text-[10.5px] font-mono text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded-full">
                    Last Sync All: {fmtTs(f.last_sync_all_at)}
                  </span>
                )}
              </div>
              <span className="text-[11px] text-slate-400">
                Automated sync runs server-side every {f.cron_interval_minutes || 30} minutes via Cloudflare Worker cron (no login or computer required).
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
              <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 px-3 py-2">
                <div className="text-slate-400 font-semibold">Listing Pull</div>
                <div className="text-slate-100 font-mono mt-0.5">Last updated: {fmtTs(f.last_listing_pull_at)}</div>
              </div>
              <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 px-3 py-2">
                <div className="text-slate-400 font-semibold">Operations Pull</div>
                <div className="text-slate-100 font-mono mt-0.5">Last updated: {fmtTs(f.last_operations_pull_at)}</div>
              </div>
              <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 px-3 py-2">
                <div className="text-slate-400 font-semibold">Reconcile</div>
                <div className="text-slate-100 font-mono mt-0.5">Last run: {fmtTs(f.last_reconcile_at)}</div>
              </div>
              <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 px-3 py-2">
                <div className="text-slate-400 font-semibold">Attention Detection</div>
                <div className="text-slate-100 font-mono mt-0.5">Last run: {fmtTs(f.last_attention_run_at)}</div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 1b. Unified Attention Queue Summary */}
      {(() => {
        const ac = attentionSummary?.counts || { open_total: 0, critical: 0, warning: 0, info: 0, store_reports_count: 0 };
        const actionableTotal = Number(ac.critical || 0) + Number(ac.warning || 0);
        const oldestCrit = attentionSummary?.oldest_critical || null;
        const lastRun = attentionSummary?.latest_run || null;
        const isZero = actionableTotal === 0;
        if (isZero) {
          return (
            <div className="rounded-2xl p-4 bg-slate-900/60 border border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-xs text-slate-300">
                <CheckCircle2 className="w-4 h-4 text-slate-400 flex-shrink-0" />
                <div>
                  <span className="font-semibold text-slate-200">No open attention items.</span>{' '}
                  <span className="text-slate-400">
                    {lastRun
                      ? `Last detection run: ${formatEasternDateTime(lastRun.completed_at || lastRun.started_at)}.`
                      : 'No detection run recorded yet.'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRunAttentionFromDashboard}
                  disabled={runningAttention}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${runningAttention ? 'animate-spin' : ''}`} />
                  <span>{runningAttention ? 'Running...' : 'Run detection now'}</span>
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('attention')}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
                  >
                    Open Queue
                  </button>
                )}
              </div>
            </div>
          );
        }
        return (
          <div className={`rounded-2xl p-4 border flex flex-col gap-3 ${
            ac.critical > 0 ? 'bg-red-950/20 border-red-500/35' : 'bg-amber-950/15 border-amber-500/30'
          }`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-black uppercase tracking-wider text-white">Attention Queue</span>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?severity=critical')}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border cursor-pointer ${
                    ac.critical > 0 ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                  }`}
                >
                  {ac.critical} Critical
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate?.('attention?severity=warning')}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border cursor-pointer ${
                    ac.warning > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                  }`}
                >
                  {ac.warning} Warning
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRunAttentionFromDashboard}
                  disabled={runningAttention}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${runningAttention ? 'animate-spin' : ''}`} />
                  <span>{runningAttention ? 'Running...' : 'Run detection now'}</span>
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('attention')}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 cursor-pointer"
                  >
                    <span>View Attention Queue</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
            {oldestCrit && (
              <div className="text-xs text-red-100 bg-red-950/40 border border-red-500/30 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words">
                  <strong>Oldest critical:</strong> {oldestCrit.title}
                </span>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate(`attention?rule=${encodeURIComponent(oldestCrit.rule)}`)}
                    className="text-red-200 hover:text-white underline font-semibold whitespace-nowrap cursor-pointer"
                  >
                    Inspect
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* 1b-2. Store reports (standing aging, specifics, and pricing reports outside Attention) */}
      {(() => {
        const reports = Array.isArray(data?.store_reports) && data.store_reports.length > 0
          ? data.store_reports
          : (Array.isArray(attentionSummary?.store_reports) ? attentionSummary.store_reports : []);
        if (reports.length === 0) return null;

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
          <div
            data-testid="store-reports-section"
            className="rounded-2xl p-4 bg-slate-900/60 border border-slate-800 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-black uppercase tracking-wider text-cyan-300">Store reports</h2>
                <p className="text-[11px] text-slate-400">
                  Standing aging, listing specifics, and pricing reports. These stay out of your Attention badge.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-cyan-500/10 text-cyan-200 border border-cyan-500/30">
                {reports.length} report{reports.length === 1 ? '' : 's'}
              </span>
            </div>
            <div className="divide-y divide-slate-800/80 rounded-xl border border-slate-800/80 bg-slate-950/50">
              {reports.map(report => {
                const ev = report?.evidence || {};
                const count = Array.isArray(ev.items) ? ev.items.length : (ev.count ?? 1);
                const basis = report.report_basis || ev.clears_when || '';
                return (
                  <div
                    key={report.id}
                    data-store-report-rule={report.rule}
                    className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-slate-100 break-words">{report.title}</span>
                        <span className="px-1.5 py-0.2 rounded-full text-[10.5px] font-mono font-bold bg-slate-800 text-cyan-200 border border-slate-700">
                          {count}
                        </span>
                      </div>
                      {basis && (
                        <p className="text-[11px] text-slate-400 break-words">{basis}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => openReportItems(report)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 whitespace-nowrap cursor-pointer flex items-center gap-1"
                    >
                      <span>View items</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* 1c. Compact Operations Strip (Rec #3: Shipping, Returns, Fee Drift, Funds) */}
      {opsSummary && (() => {
        const oc = opsSummary.counts || {};
        const funds = opsSummary.funds || null;
        return (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=shipping')}
              className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-cyan-500/40 text-left transition-colors cursor-pointer"
            >
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Needs to Ship</div>
              <div className="text-lg font-black font-mono text-white mt-0.5 flex items-center gap-2">
                <span>{oc.needs_to_ship ?? 0}</span>
                {(oc.ship_overdue || 0) > 0 && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-500/20 text-red-200 border border-red-500/40">
                    {oc.ship_overdue} overdue
                  </span>
                )}
              </div>
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=returns')}
              className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-amber-500/40 text-left transition-colors cursor-pointer"
            >
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Open Cases</div>
              <div className="text-lg font-black font-mono text-white mt-0.5">{oc.open_cases ?? 0}</div>
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=fees')}
              className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-amber-500/40 text-left transition-colors cursor-pointer"
            >
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Fee Drift</div>
              <div className="text-lg font-black font-mono text-amber-300 mt-0.5">{oc.fee_drift_sales ?? 0}</div>
            </button>
            <button
              type="button"
              onClick={() => onNavigate?.('sales?tab=fees')}
              className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-emerald-500/40 text-left transition-colors cursor-pointer"
            >
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">eBay Funds</div>
              <div className="text-sm font-black font-mono text-emerald-300 mt-1">
                {fmtCurrency(funds?.available_funds ?? 0)} <span className="text-[11px] font-normal text-slate-400">avail</span>
              </div>
              {(funds?.processing_funds || 0) > 0 && (
                <div className="text-[10px] font-mono text-slate-400">+{fmtCurrency(funds.processing_funds)} processing</div>
              )}
            </button>
          </div>
        );
      })()}

      {/* 1d. Compact Photo Verification Summary Strip (Rec #5) */}
      {photoSummary && (
        <div className="rounded-xl p-3 bg-slate-900/60 border border-slate-800 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-bold uppercase tracking-wider text-slate-200">Photo Verification</span>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-slate-800 text-slate-200 border border-slate-700">
                {photoSummary.checked ?? 0} checked
              </span>
              <button
                type="button"
                onClick={() => onNavigate?.('attention?rule=photo_url_broken')}
                className={`px-2 py-0.5 rounded-full text-[11px] font-mono border cursor-pointer ${
                  (photoSummary.broken || 0) > 0 ? 'bg-red-500/20 text-red-200 border-red-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                {photoSummary.broken ?? 0} broken
              </button>
              <button
                type="button"
                onClick={() => onNavigate?.('attention?rule=photo_ebay_parity_drift')}
                className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-cyan-500/15 text-cyan-200 border border-cyan-500/35 cursor-pointer"
              >
                {photoSummary.parity_drift ?? 0} parity drift
              </button>
              <button
                type="button"
                onClick={() => onNavigate?.('attention?rule=photo_hologram_mismatch')}
                className={`px-2 py-0.5 rounded-full text-[11px] font-mono border cursor-pointer ${
                  (photoSummary.mismatch_flagged || 0) > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                {photoSummary.mismatch_flagged ?? 0} mismatch
              </button>
              <button
                type="button"
                onClick={() => onNavigate?.('attention?rule=photo_duplicate_across_items')}
                className={`px-2 py-0.5 rounded-full text-[11px] font-mono border cursor-pointer ${
                  (photoSummary.duplicate_groups || 0) > 0 ? 'bg-amber-500/20 text-amber-200 border-amber-500/40' : 'bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                {photoSummary.duplicate_groups ?? 0} duplicates
              </button>
            </div>
            <button
              type="button"
              onClick={handleCheckPhotosBatch}
              disabled={checkingPhotosBatch}
              className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${checkingPhotosBatch ? 'animate-spin' : ''}`} />
              <span>{checkingPhotosBatch ? 'Checking...' : 'Check Batch (Max 10)'}</span>
            </button>
          </div>
          {photoBatchMsg && (
            <div className={`text-[11px] px-2.5 py-1.5 rounded-lg border break-words ${
              photoBatchMsg.type === 'error'
                ? 'bg-red-500/10 border-red-500/35 text-red-200'
                : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
            }`}>
              {photoBatchMsg.text}
            </div>
          )}
        </div>
      )}

      {/* Listing Quality & Pricing Summary Card (Rec #4) */}
      {completenessSummary && completenessSummary.total > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <button
            type="button"
            onClick={() => { setDataHealthFilter?.('All'); onNavigate?.('inventory'); }}
            className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-cyan-500/40 text-left transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Avg Quality</div>
            <div className="text-lg font-black font-mono text-cyan-300 mt-0.5">{completenessSummary.avg_score}/100</div>
          </button>
          <button
            type="button"
            onClick={() => { setDataHealthFilter?.('completeness_poor'); onNavigate?.('inventory'); }}
            className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-red-500/40 text-left transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Poor (&lt;60)</div>
            <div className="text-lg font-black font-mono text-red-300 mt-0.5">{completenessSummary.by_grade?.Poor ?? 0}</div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate?.('attention?rule=price_above_market')}
            className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-amber-500/40 text-left transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Above Mkt</div>
            <div className="text-lg font-black font-mono text-amber-300 mt-0.5">{completenessSummary.above_market ?? 0}</div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate?.('attention?rule=price_below_market')}
            className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-cyan-500/40 text-left transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Below Mkt</div>
            <div className="text-lg font-black font-mono text-cyan-300 mt-0.5">{completenessSummary.below_market ?? 0}</div>
          </button>
          <button
            type="button"
            onClick={() => onNavigate?.('attention?rule=comp_snapshot_stale')}
            className="rounded-xl p-3 bg-slate-900/70 hover:bg-slate-900 border border-slate-800 hover:border-slate-600 text-left transition-colors cursor-pointer col-span-2 sm:col-span-1"
          >
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">No/Stale Comps</div>
            <div className="text-lg font-black font-mono text-slate-200 mt-0.5">
              {(completenessSummary.no_snapshot ?? 0) + (completenessSummary.stale ?? 0)}
            </div>
          </button>
        </div>
      )}

      {/* 2. Executive KPI Cards Grid (6 High-Impact Metrics) */}
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
        {/* Active Capital Tied Up */}
        <div className="glass-card rounded-xl p-4 border border-blue-500/20 hover:border-blue-500/40 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-blue-400 uppercase tracking-wider">Active Capital</span>
            <div className="w-6 h-6 rounded-lg bg-blue-500/10 flex items-center justify-center text-blue-400">
              <DollarSign className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className="text-xl font-black text-white mt-2 font-mono">
            {fmtCurrency(inv.capital_tied_up)}
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            Listed: <strong className="text-slate-300">{fmtCurrency(inv.listed_capital)}</strong> · Idle: <strong className="text-blue-300">{fmtCurrency(inv.available_capital)}</strong>
          </p>
        </div>

        {/* Expected Gross Realization (List Value) */}
        <div className="glass-card rounded-xl p-4 border border-amber-500/20 hover:border-amber-500/40 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-amber-400 uppercase tracking-wider">Potential Gross</span>
            <div className="w-6 h-6 rounded-lg bg-amber-500/10 flex items-center justify-center text-amber-400">
              <Tag className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className="text-xl font-black text-amber-300 mt-2 font-mono">
            {fmtCurrency(inv.listed_potential_revenue)}
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            Unrealized: <strong className="text-emerald-400">+{fmtCurrency(inv.unrealized_profit)}</strong>
          </p>
        </div>

        {/* Realized Net Profit (Lifetime) */}
        <div className="glass-card rounded-xl p-4 border border-emerald-500/20 hover:border-emerald-500/40 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider">Realized Net Gain</span>
            <div className="w-6 h-6 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400">
              <TrendingUp className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className={`text-xl font-black mt-2 font-mono ${sales.total_net_profit >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
            {sales.total_net_profit >= 0 ? '+' : ''}{fmtCurrency(sales.total_net_profit)}
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            from <strong className="text-slate-200">{sales.total_sales}</strong> sold items
          </p>
        </div>

        {/* Blended ROI & Cash Turnaround */}
        <div className="glass-card rounded-xl p-4 border border-cyan-500/20 hover:border-cyan-500/40 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-cyan-400 uppercase tracking-wider">Blended ROI</span>
            <div className="w-6 h-6 rounded-lg bg-cyan-500/10 flex items-center justify-center text-cyan-400">
              <BarChart2 className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className={`text-xl font-black mt-2 font-mono ${sales.blended_roi >= 0 ? 'text-cyan-300' : 'text-red-400'}`}>
            {fmtPct(sales.blended_roi)}
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            Avg Turn: <strong className="text-slate-300">{sales.avg_days_to_sell} days</strong>
          </p>
        </div>

        {/* Active Listing Coverage */}
        <div className="glass-card rounded-xl p-4 border border-purple-500/20 hover:border-purple-500/40 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-purple-400 uppercase tracking-wider">Listing Coverage</span>
            <div className="w-6 h-6 rounded-lg bg-purple-500/10 flex items-center justify-center text-purple-400">
              <Gavel className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className="text-xl font-black text-purple-300 mt-2 font-mono">
            {inv.listed_items} <span className="text-xs font-normal text-slate-400">/ {activeCount}</span>
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            <strong className="text-slate-200">{fmtPct(listingCoveragePct)}</strong> active for sale
            {listedCounts && listedCounts.listed_without_ebay_id > 0 && (
              <span className="block text-[10px] text-amber-300/90 mt-0.5">
                {listedCounts.listed_with_ebay_id} w/ eBay ID, {listedCounts.listed_without_ebay_id} w/o
              </span>
            )}
          </p>
        </div>

        {/* Stagnant Listings Radar Card */}
        <div className={`glass-card rounded-xl p-4 border transition-all ${
          agingSummary.aging_candidates_count > 0 ? 'border-amber-500/30 bg-amber-500/[0.03]' : 'border-slate-800'
        }`}>
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-300 uppercase tracking-wider">Aging Listings</span>
            <div className={`w-6 h-6 rounded-lg flex items-center justify-center ${
              agingSummary.aging_candidates_count > 0 ? 'bg-amber-500/15 text-amber-400' : 'bg-slate-800 text-slate-400'
            }`}>
              <Clock className="w-3.5 h-3.5" />
            </div>
          </div>
          <p className={`text-xl font-black mt-2 font-mono ${
            agingSummary.aging_candidates_count > 0 ? 'text-amber-400' : 'text-slate-300'
          }`}>
            {agingSummary.aging_candidates_count}{' '}
            <span className="text-xs font-normal text-slate-400">
              {agingSummary.aging_candidates_count === 1 ? 'item' : 'items'}
            </span>
          </p>
          <p className="text-[10.5px] text-slate-400 mt-1">
            {agingSummary.liquidation_count > 0 ? (
              <span className="text-red-400 font-semibold">{agingSummary.liquidation_count} in liquidation (90d+)</span>
            ) : (
              <span>{agingSummary.fresh_count} fresh listings</span>
            )}
          </p>
        </div>
      </div>

      {/* 2b. Canonical Listed Counts Parity Strip (single contract shared with Reports & Attention) */}
      {listedCounts && (
        <ListedCountsBadge listedCounts={listedCounts} testId="dashboard-listed-counts" />
      )}

      {/* 2b2. Compact Cached Listing Traffic Summary (0 live eBay calls on load) */}
      {data?.traffic_summary && data.traffic_summary.tracked_listings > 0 && (() => {
        const ts = data.traffic_summary;
        const lastCheckedLabel = ts.last_fetched_at
          ? `${formatEasternDateTime(ts.last_fetched_at)} (${ts.is_fresh ? 'Fresh' : 'Stale'})`
          : 'Not checked yet';
        return (
          <div
            data-testid="dashboard-traffic-summary"
            className="rounded-xl px-4 py-2.5 bg-slate-900/60 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300">
              <span className="font-bold text-slate-100 flex items-center gap-1.5">
                <BarChart2 className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                <span>Listing Traffic (30d saved)</span>
              </span>
              <span className="font-mono text-sky-300">
                <strong className="text-white">{(ts.total_page_views_30d || 0).toLocaleString()}</strong> views
              </span>
              <span className="font-mono text-amber-300">
                <strong className="text-white">{(ts.total_impressions_30d || 0).toLocaleString()}</strong> search appearances
              </span>
              <span className="text-slate-400">
                Last checked: <strong className={ts.is_fresh ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold'}>{lastCheckedLabel}</strong>
              </span>
              <span className="text-slate-500">
                {ts.reporting_delay_note || 'eBay updates traffic numbers about one day behind.'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (setStatusFilter) setStatusFilter('Listed');
                if (onNavigate) onNavigate('inventory');
              }}
              className="text-xs font-semibold text-amber-400 hover:text-amber-300 inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Open Listed Items</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })()}

      {/* 2c. Non-Vine Invoice Spend vs. Sold Net Standing */}
      <NonVinePnlCard initialSummary={data?.non_vine_pnl} />

      {/* 3. Operational Action Center: Aging Radar & Unlisted Intake Queue */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Card A: Aging Inventory & Repricing Radar */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                  <TrendingDown className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-100">Aging Inventory &amp; Repricing Radar</h3>
                  <p className="text-[11px] text-slate-400">
                    {(() => {
                      const d10 = Number(agingSummary.decay_10_count) || 0;
                      const d20 = Number(agingSummary.decay_20_count) || 0;
                      const liq = Number(agingSummary.liquidation_count) || 0;
                      const reviewCount = d10 + d20 + liq;
                      const totalListed = (Number(agingSummary.fresh_count) || 0) + reviewCount;
                      const lockedAged = Number(agingSummary.locked_aged_count) || 0;
                      const bundleNote = listedCounts && listedCounts.listed_total !== totalListed
                        ? ` (excl. ${listedCounts.listed_total - totalListed} bundle child)`
                        : '';
                      if (reviewCount <= 0) {
                        return `0 items >30d - all ${totalListed} listed items${bundleNote} are fresh (0-30d)`;
                      }
                      return (
                        <span className="text-amber-400 font-semibold">
                          {reviewCount} of {totalListed} listed items{bundleNote} &gt;30d ({d10} at 31-60d + {d20} at 61-90d + {liq} at 90d+){lockedAged > 0 ? ` | ${lockedAged} price-locked` : ''}
                        </span>
                      );
                    })()}
                  </p>
                </div>
              </div>

              <button
                onClick={() => setRepriceModalOpen(true)}
                className="px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 shadow-sm transition-all"
              >
                <span>Launch Engine</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Visual 4-Tier Distribution Bar */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4 p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 text-center font-mono">
              <div className="p-1.5 rounded-lg bg-slate-900/60">
                <span className="text-[10px] text-slate-400 block font-sans">0-30d Fresh</span>
                <span className="text-sm font-black text-emerald-400">{agingSummary.fresh_count}</span>
              </div>
              <div className="p-1.5 rounded-lg bg-slate-900/60">
                <span className="text-[10px] text-slate-400 block font-sans">31-60d (-10%)</span>
                <span className="text-sm font-black text-amber-400">{agingSummary.decay_10_count}</span>
              </div>
              <div className="p-1.5 rounded-lg bg-slate-900/60">
                <span className="text-[10px] text-slate-400 block font-sans">61-90d (-20%)</span>
                <span className="text-sm font-black text-orange-400">{agingSummary.decay_20_count}</span>
              </div>
              <div className="p-1.5 rounded-lg bg-slate-900/60">
                <span className="text-[10px] text-slate-400 block font-sans">90d+ Liq</span>
                <span className="text-sm font-black text-red-400">{agingSummary.liquidation_count}</span>
              </div>
            </div>

            {/* List of Oldest Stagnant Listings */}
            <div className="space-y-2">
              <span className="text-[10.5px] uppercase font-bold text-slate-400 tracking-wider block">
                Oldest Active Listings on Market
              </span>
              {stagnantListings.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 rounded-xl bg-slate-950/30 border border-slate-900">
                  No active listings found.
                </div>
              ) : (
                stagnantListings.map(item => (
                  <div key={item.id} className="p-2.5 rounded-xl bg-slate-950/50 border border-slate-800/70 hover:border-slate-700 flex items-center justify-between transition-colors">
                    <div className="min-w-0 pr-3">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-slate-200 truncate">{item.item_name}</span>
                        {item.reprice_locked ? (
                          <span title="Price locked from markdown"><Lock className="w-3 h-3 text-amber-400 flex-shrink-0" /></span>
                        ) : null}
                      </div>
                      <p className="text-[10.5px] text-slate-400 mt-0.5 font-mono truncate">
                        {item.sku || 'No SKU'} · <span className="text-amber-400">{item.platform || 'eBay'}</span> · Cost: {fmtCurrency(item.true_total_cost)} · Floor: {fmtCurrency(item.min_sell_price)}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 flex-shrink-0">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                        item.days_listed > 90
                          ? 'bg-red-500/15 text-red-300 border-red-500/30'
                          : item.days_listed > 60
                          ? 'bg-orange-500/15 text-orange-300 border-orange-500/30'
                          : item.days_listed > 30
                          ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                          : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      }`}>
                        {item.days_listed}d
                      </span>
                      <span className="text-xs font-bold text-slate-200 font-mono">
                        {fmtCurrency(item.current_list_price)}
                      </span>
                      <button
                        onClick={() => setRepriceModalOpen(true)}
                        className="px-2 py-0.5 rounded text-[10.5px] font-semibold bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 transition-all"
                      >
                        Reprice
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Card B: Action Required: Unlisted Intake Queue */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
                  <Package className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-100">Unlisted Intake Queue</h3>
                  <p className="text-[11px] text-slate-400">
                    {inv.available_items > 0 ? (
                      <span><strong className="text-blue-400">{fmtCurrency(inv.available_capital)}</strong> idle capital across <strong className="text-white">{inv.available_items}</strong> unlisted {inv.available_items === 1 ? 'item' : 'items'}</span>
                    ) : (
                      'All acquired inventory is actively listed'
                    )}
                  </p>
                </div>
              </div>

              <button
                onClick={() => {
                  if (setStatusFilter) setStatusFilter('Available');
                  if (onNavigate) onNavigate('inventory');
                }}
                className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-500 hover:bg-blue-400 text-slate-950 flex items-center gap-1 shadow-sm transition-all"
              >
                <span>View All ({inv.available_items})</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* List of Top Capital Unlisted Items */}
            <div className="space-y-2 mt-4">
              <span className="text-[10.5px] uppercase font-bold text-slate-400 tracking-wider block">
                Highest-Capital Items Awaiting Listing
              </span>
              {unlistedQueue.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 rounded-xl bg-slate-950/30 border border-slate-900">
                  Zero backlog! 100% of available inventory is actively listed for sale.
                </div>
              ) : (
                unlistedQueue.map(item => (
                  <div key={item.id} className="p-2.5 rounded-xl bg-slate-950/50 border border-slate-800/70 hover:border-slate-700 flex items-center justify-between transition-colors">
                    <div className="min-w-0 pr-3">
                      <p className="text-xs font-semibold text-slate-200 truncate">{item.item_name}</p>
                      <p className="text-[10.5px] text-slate-400 mt-0.5 font-mono truncate">
                        {item.category || 'General'} · Inv: {item.invoice_ref || 'None'} · Floor: {fmtCurrency(item.min_sell_price)}
                      </p>
                    </div>

                    <div className="flex items-center gap-2.5 flex-shrink-0">
                      <div className="text-right">
                        <span className="text-xs font-bold text-blue-400 font-mono block">
                          {fmtCurrency(item.true_total_cost)}
                        </span>
                        <span className="text-[10px] text-slate-400 block font-mono">
                          Target: {fmtCurrency(item.suggested_list_price)}
                        </span>
                      </div>
                      <button
                        onClick={() => {
                          if (setSearch) setSearch(item.sku || item.item_name);
                          if (setStatusFilter) setStatusFilter('Available');
                          if (onNavigate) onNavigate('inventory');
                        }}
                        className="px-2 py-1 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all flex items-center gap-1"
                      >
                        <span>List</span>
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 4. Main Analytics Row: Monthly Velocity + Category Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Monthly Sales Performance Bar Chart */}
        <div className="lg:col-span-2 glass-card rounded-2xl p-5 border border-slate-800 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-amber-400" />
                  Monthly Realized Performance
                </h3>
                <p className="text-xs text-slate-400">Gross revenue vs realized net gain by month</p>
              </div>
              <div className="flex items-center gap-3 text-[11px]">
                <span className="flex items-center gap-1 text-slate-400">
                  <span className="w-2.5 h-2.5 rounded-sm bg-purple-500/80"></span> Gross
                </span>
                <span className="flex items-center gap-1 text-slate-400">
                  <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500"></span> Net Profit
                </span>
              </div>
            </div>

            {monthlyTrend.length === 0 ? (
              <div className="h-44 flex flex-col items-center justify-center text-slate-600">
                <Clock className="w-6 h-6 mb-2 text-slate-700" />
                <p className="text-xs">No historical monthly sales logged yet</p>
              </div>
            ) : (
              <div className="h-48 flex items-end gap-3 pt-6 pb-2 px-2 overflow-x-auto">
                {monthlyTrend.map((m) => {
                  const grossHeight = Math.max(8, Math.min(100, (m.gross_volume / maxMonthlyGross) * 100));
                  const profitHeight = Math.max(4, Math.min(100, (Math.max(0, m.net_profit) / maxMonthlyGross) * 100));
                  return (
                    <div key={m.month} className="flex-1 min-w-[48px] flex flex-col items-center gap-1 group">
                      <div className="w-full flex items-end justify-center gap-1 h-36">
                        {/* Gross Bar */}
                        <div
                          style={{ height: `${grossHeight}%` }}
                          className="w-3 rounded-t bg-purple-500/60 group-hover:bg-purple-400 transition-all relative"
                          title={`Gross: ${fmtCurrency(m.gross_volume)}`}
                        />
                        {/* Net Profit Bar */}
                        <div
                          style={{ height: `${profitHeight}%` }}
                          className={`w-3 rounded-t transition-all ${m.net_profit >= 0 ? 'bg-emerald-500 group-hover:bg-emerald-400' : 'bg-red-500'}`}
                          title={`Profit: ${fmtCurrency(m.net_profit)}`}
                        />
                      </div>
                      <span className="text-[10px] text-slate-400 whitespace-nowrap mt-1 font-mono">
                        {m.month.slice(5)}/{m.month.slice(2, 4)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-800/60 flex items-center justify-between text-xs text-slate-400">
            <span>Total Lifetime Sales Volume: <strong className="text-slate-200">{fmtCurrency(sales.total_gross_sales)}</strong></span>
            <span>Platform Fees Paid: <strong className="text-red-400">-{fmtCurrency(sales.total_platform_fees)}</strong></span>
          </div>
        </div>

        {/* Category Capital Allocation Breakdown */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                <Layers className="w-4 h-4 text-amber-400" />
                Capital by Category
              </h3>
              <span className="text-xs text-slate-400">{categories.length} {categories.length === 1 ? 'category' : 'categories'}</span>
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
                return (
                  <div className="h-44 flex flex-col items-center justify-center text-slate-600">
                    <Package className="w-6 h-6 mb-2 text-slate-700" />
                    <p className="text-xs">No active inventory categories</p>
                  </div>
                );
              }
              return (
                <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
                  {visibleCategories.map((c) => {
                    const catLabel = String(c.category || '').trim() || 'Uncategorized';
                    const pct = inv.capital_tied_up > 0 ? (c.capital_tied_up / inv.capital_tied_up) * 100 : 0;
                    return (
                      <div key={catLabel} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-slate-300 font-medium flex items-center gap-1.5">
                            <Tag className="w-3 h-3 text-amber-400/70" />
                            {catLabel}
                          </span>
                          <div className="text-right">
                            <span className="text-slate-200 font-semibold">{fmtCurrency(c.capital_tied_up)}</span>
                            <span className="text-[10px] text-slate-400 ml-1.5">({c.item_count} {c.item_count === 1 ? 'item' : 'items'})</span>
                          </div>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            style={{ width: `${Math.min(100, pct)}%` }}
                            className="h-full rounded-full bg-gradient-to-r from-amber-500 to-amber-300"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-800/60 flex items-center justify-between text-xs text-slate-400">
            <span>Active Capital: <strong className="text-amber-400">{fmtCurrency(inv.capital_tied_up)}</strong></span>
            {onNavigate && (
              <button
                onClick={() => onNavigate('inventory')}
                className="text-amber-400 hover:text-amber-300 font-semibold flex items-center gap-1"
              >
                View Inventory →
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 5. Secondary Distribution Matrix: Authenticators + Platform Breakdown */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Authenticator Distribution */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-blue-400" />
              Authentication &amp; Certification Mix
            </h3>
            <span className="text-xs text-slate-400">{authenticators.length} {authenticators.length === 1 ? 'entity' : 'entities'}</span>
          </div>

          {authenticators.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-600">
              No authentication data recorded
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2.5">
              {authenticators.map(a => (
                <div key={a.authenticator} className="glass-card-light rounded-xl p-2.5 border border-slate-800">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-200 truncate" title={a.authenticator}>
                      {a.authenticator}
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold text-blue-400 bg-blue-500/10">
                      {a.count} pcs
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-400 mt-1">
                    Value: <strong className="text-slate-300">{fmtCurrency(a.capital_tied_up)}</strong>
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Marketplace / Platform Performance */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <ShoppingBag className="w-4 h-4 text-emerald-400" />
              Sales Channels &amp; Platform Velocity
            </h3>
            <span className="text-xs text-slate-400">{platformStats.length} channels</span>
          </div>

          {data?.channels_summary && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3 text-[11px]">
              <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-800">
                <div className="text-slate-400">eBay Active</div>
                <div className="font-mono font-bold text-emerald-300">{data.channels_summary.ebay_active ?? 0}</div>
              </div>
              <div className="p-2 rounded-xl bg-slate-950/70 border border-sky-500/25">
                <div className="text-slate-400">FB Active</div>
                <div className="font-mono font-bold text-sky-300">{data.channels_summary.fb_active ?? 0}</div>
              </div>
              <div className="p-2 rounded-xl bg-slate-950/70 border border-amber-500/25">
                <div className="text-slate-400">Cross-Listed</div>
                <div className="font-mono font-bold text-amber-300">{data.channels_summary.cross_listed ?? 0}</div>
              </div>
              <div className="p-2 rounded-xl bg-slate-950/70 border border-slate-800">
                <div className="text-slate-400">FB Due Renew</div>
                <div className={`font-mono font-bold ${(data.channels_summary.fb_stale_renew || 0) > 0 ? 'text-amber-300' : 'text-slate-300'}`}>
                  {data.channels_summary.fb_stale_renew ?? 0}
                </div>
              </div>
            </div>
          )}

          {Array.isArray(data?.channel_sales_rollup) && data.channel_sales_rollup.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">
              {data.channel_sales_rollup.map(ch => (
                <span key={ch.label} className="px-2 py-0.5 rounded-lg bg-slate-900 border border-slate-700 text-[10px] font-semibold text-slate-300">
                  {ch.label}: {ch.sales_count} ({fmtCurrency(ch.gross_volume)})
                </span>
              ))}
            </div>
          )}

          {platformStats.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-600">
              No platform sales records logged yet
            </div>
          ) : (
            <div className="space-y-2">
              {platformStats.map(p => (
                <div key={p.platform} className="glass-card-light rounded-xl p-3 border border-slate-800 flex items-center justify-between">
                  <div>
                    <span className="text-xs font-bold text-amber-400">{p.platform}</span>
                    <p className="text-[10px] text-slate-400 mt-0.5">{p.sales_count} {p.sales_count === 1 ? 'sale' : 'sales'} completed</p>
                  </div>
                  <div className="text-right">
                    <span className="text-xs font-bold text-slate-200">{fmtCurrency(p.gross_volume)}</span>
                    <p className="text-[10px] text-emerald-400 font-semibold mt-0.5">+{fmtCurrency(p.net_profit)} profit</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 6. Three-Column Feeds: Alerts vs Recent Sales vs Latest Intake */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Market Alerts Panel */}
        <div className="h-96">
          <MarketAlertsPanel />
        </div>

        {/* Recent Closed Sales */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800 h-96 overflow-y-auto">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-emerald-400" />
              Recent Closed Transactions
            </h3>
            {onNavigate && (
              <button
                onClick={() => onNavigate('sales')}
                className="text-xs text-amber-400 hover:text-amber-300 font-medium"
              >
                All Sales ({sales.total_sales}) →
              </button>
            )}
          </div>

          {recentSales.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-600">
              No sales logged yet. Record your first sale using the button above.
            </div>
          ) : (
            <div className="space-y-2">
              {recentSales.map(s => (
                <div key={s.id} className="p-2.5 rounded-xl bg-slate-950/40 border border-slate-800/60 flex items-center justify-between">
                  <div className="min-w-0 pr-2">
                    <p className="text-xs font-semibold text-slate-200 truncate">{s.item_name}</p>
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      Sold {formatEasternDate(s.sale_date)} · <span className="text-amber-400">{s.platform}</span> · {s.athlete_person || s.category}
                    </p>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <div className="flex items-center gap-2 justify-end">
                      <span className="text-xs font-bold text-slate-200">{fmtCurrency(s.gross_sale_price)}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${s.net_profit >= 0 ? 'text-emerald-400 bg-emerald-500/10' : 'text-red-400 bg-red-500/10'}`}>
                        {fmtPct(s.roi_pct)}
                      </span>
                    </div>
                    <p className="text-[10px] text-emerald-400 font-semibold mt-0.5">+{fmtCurrency(s.net_profit)}</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Live Latest Inventory Intake Feed */}
        <div className="glass-card rounded-2xl p-5 border border-slate-800 h-96 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-400" />
              Latest Inventory Intake
            </h3>
            <button
              onClick={() => {
                if (setStatusFilter) setStatusFilter('all');
                if (onNavigate) onNavigate('inventory');
              }}
              className="text-[11px] font-semibold text-amber-400 hover:text-amber-300 flex items-center gap-1"
            >
              View All <ArrowRight className="w-3 h-3" />
            </button>
          </div>

          {recentAcquisitions.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-slate-500 text-xs text-center gap-2">
              <Package className="w-6 h-6 text-slate-600" />
              <p>No inventory intake recorded yet.</p>
              <button
                onClick={() => onNavigate && onNavigate('inventory')}
                className="px-3 py-1.5 rounded-lg bg-amber-500/15 text-amber-300 border border-amber-500/30 font-semibold hover:bg-amber-500/25 transition-colors"
              >
                Open Inventory Hub
              </button>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {recentAcquisitions.slice(0, 6).map((acq) => {
                const statusBadge =
                  acq.status === 'Sold'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : acq.status === 'Listed'
                    ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/30';
                return (
                  <button
                    key={acq.id}
                    onClick={() => {
                      if (setStatusFilter) setStatusFilter('all');
                      if (setSearch) setSearch(acq.item_name || '');
                      if (onNavigate) onNavigate('inventory');
                    }}
                    className="w-full p-2.5 rounded-xl bg-slate-900/70 hover:bg-slate-900 border border-slate-800/80 hover:border-amber-500/30 text-left transition-all flex items-center justify-between gap-2.5 group"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border ${statusBadge}`}>
                          {acq.status || 'Available'}
                        </span>
                        <span className="text-[10px] text-slate-400 truncate">
                          {acq.category || 'Uncategorized'}
                          {acq.invoice_ref ? ` | ${acq.invoice_ref}` : ''}
                        </span>
                      </div>
                      <p className="text-xs font-semibold text-slate-200 group-hover:text-amber-200 truncate">
                        {acq.item_name}
                      </p>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <p className="text-xs font-mono font-bold text-slate-200">
                        {fmtCurrency(acq.true_total_cost ?? acq.unit_price ?? 0)}
                      </p>
                      <p className="text-[10px] font-mono text-emerald-400">
                        Floor {fmtCurrency(acq.min_sell_price ?? acq.suggested_list_price ?? 0)}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="pt-2.5 mt-2 border-t border-slate-800/80 text-[10.5px] text-slate-400 flex items-center justify-between">
            <button
              onClick={() => setRepriceModalOpen(true)}
              className="text-amber-400 hover:text-amber-300 font-semibold flex items-center gap-1"
            >
              <TrendingDown className="w-3 h-3" />
              Reprice ({agingSummary.aging_candidates_count})
            </button>
            <span className="text-slate-400 font-mono">Press / to search</span>
          </div>
        </div>
      </div>

      {/* 6b. Profitability Attribution Matrix */}
      <div className="glass-card rounded-2xl p-5 border border-slate-800 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
            <BarChart2 className="w-4 h-4 text-amber-400" />
            Profitability Attribution &amp; Sell-Through
          </h3>
          <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
            {[
              { id: 'by_category', label: 'By Category' },
              { id: 'by_authenticator', label: 'By Authenticator' },
              { id: 'by_source_vendor', label: 'By Source' }
            ].map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setAttrTab(tab.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${
                  attrTab === tab.id
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
        {(attribution[attrTab] || []).length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">No attribution data yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="py-2 pr-3">Segment</th>
                  <th className="py-2 px-2 text-right">Items</th>
                  <th className="py-2 px-2 text-right">Sold</th>
                  <th className="py-2 px-2 text-right">Sell-Through</th>
                  <th className="py-2 px-2 text-right">Net Profit</th>
                  <th className="py-2 px-2 text-right">Blended ROI</th>
                  <th className="py-2 pl-2 text-right">Avg Days</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {(attribution[attrTab] || []).map(row => (
                  <tr key={row.label} className="hover:bg-slate-900/40">
                    <td className="py-2 pr-3 font-semibold text-slate-200">{row.label}</td>
                    <td className="py-2 px-2 text-right font-mono text-slate-300">{row.item_count}</td>
                    <td className="py-2 px-2 text-right font-mono text-slate-300">{row.sold_count}</td>
                    <td className="py-2 px-2 text-right font-mono text-cyan-300">{Number(row.sell_through_rate || 0).toFixed(1)}%</td>
                    <td className={`py-2 px-2 text-right font-mono font-bold ${row.net_profit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {fmtCurrency(row.net_profit)}
                    </td>
                    <td className="py-2 px-2 text-right font-mono text-amber-300">{(Number(row.blended_roi || 0) * 100).toFixed(1)}%</td>
                    <td className="py-2 pl-2 text-right font-mono text-slate-400">{row.avg_days_to_sell}d</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 7. Mounted Aging Markdown Modal for 1-Click Operations */}
      <AgingMarkdownModal
        isOpen={repriceModalOpen}
        onClose={() => setRepriceModalOpen(false)}
        onApplied={() => {
          fetchDashboard();
        }}
      />
      <ReconcileQueueModal
        isOpen={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        onApplied={() => fetchDashboard()}
      />
    </div>
  );
}
