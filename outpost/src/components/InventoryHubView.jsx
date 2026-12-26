import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Package, AlertCircle, CheckCircle2, Loader2, UploadCloud, Tag, RefreshCw, TableProperties, LayoutGrid, Shield, ShieldCheck, X } from 'lucide-react';
import { useInventory } from '../context/InventoryContext';
import { deleteItem, getItem, updateItem } from '../utils/auctionApi';
import { cleanEbaySearchQuery } from '../utils/ebaySearch';
import { fmtCurrency, formatPercent } from '../utils/formulaPreview';
import { computeFeeBreakdown } from '../utils/feeEngine';
import { matchesDataHealthFilter } from '../utils/listingReadiness';
import { unwrapHydratedItemResponse } from '../utils/attentionHelpers';

// Sub-components
import { InventoryCommandBar } from './inventory/InventoryCommandBar';
import { SavedViewsBar } from './inventory/SavedViewsBar';
import { BulkActionBar } from './inventory/BulkActionBar';
import { InventoryMetricsStrip } from './inventory/InventoryMetricsStrip';
import { InventoryDataGrid } from './inventory/InventoryDataGrid';
import { PricingCardGrid } from './inventory/PricingCardGrid';
import { QueryEditModal } from './inventory/QueryEditModal';

// Modals
import { AddInvoiceModal } from './AddInvoiceModal';
import { ViewInvoiceModal } from './ViewInvoiceModal';
import { AmazonItemModal } from './AmazonItemModal';
import { SpreadsheetImporterModal } from './SpreadsheetImporterModal';
import { ListingCopyModal } from './ListingCopyModal';
import { EditItemModal } from './EditItemModal';
import { DelistPendingAlert } from './DelistPendingAlert';
import { SoldEbayVineMatcherModal } from './inventory/SoldEbayVineMatcherModal';
import { AgingMarkdownModal } from './inventory/AgingMarkdownModal';
import { ConfirmModal } from './ui/ConfirmModal';
import { ReconcileQueueModal } from './sync/ReconcileQueueModal';
import { SyncDiffModal } from './sync/SyncDiffModal';

export function InventoryHubView({ onNavigate }) {
  const {
    items,
    sortedItems,
    platforms,
    platformOptions,
    categoryOptions,
    pagination,
    statusCounts,
    listedCounts,
    search, setSearch,
    statusFilter, setStatusFilter,
    categoryFilter, setCategoryFilter,
    listingFormatFilter, setListingFormatFilter,
    prepStatusFilter, setPrepStatusFilter,
    sourceTypeFilter, setSourceTypeFilter,
    dataHealthFilter, setDataHealthFilter,
    channelFilter, setChannelFilter,
    sortConfig, handleSort,
    sortPreset, applySortPreset,
    loading, error,
    setPendingSaleItem,
    pendingCommandAction, setPendingCommandAction,
    userSettings, setUserSettings,
    syncSettings,
    portfolioKpis,
    fetchItems, refreshAll,
    updateItemLocal,
    ebaySyncing, handleSyncEbay,
    completenessMap
  } = useInventory();

  // --- Sync toast state ---
  const [syncResult, setSyncResult] = useState(null);
  const [soldMatcherOpen, setSoldMatcherOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [pullDiffItem, setPullDiffItem] = useState(null);
  const [actionError, setActionError] = useState('');
  const [selectedIds, setSelectedIds] = useState([]);

  const handleToggleSelectRow = useCallback((id) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }, []);

  const handleToggleSelectAll = useCallback((idsOnPage) => {
    setSelectedIds(prev => {
      const allSelected = idsOnPage.length > 0 && idsOnPage.every(id => prev.includes(id));
      return allSelected ? prev.filter(id => !idsOnPage.includes(id)) : Array.from(new Set([...prev, ...idsOnPage])).slice(0, 100);
    });
  }, []);

  // Open read-only Reconcile queue instead of blind sync-all
  const handleSyncEbayWithToast = () => {
    setReconcileOpen(true);
  };

  // --- View State ---
  const [viewMode, setViewModeState] = useState(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('outpost_inventory_view_mode');
      if (saved) return saved;
      if (window.innerWidth < 640) return 'pricing';
    }
    return 'table';
  });

  const setViewMode = useCallback((mode) => {
    setViewModeState(mode);
    try {
      localStorage.setItem('outpost_inventory_view_mode', mode);
    } catch (_) {}
  }, []);

  const [showMetrics, setShowMetrics] = useState(false);

  // --- Modal States ---
  const [modalOpen, setModalOpen] = useState(false);
  const [amazonModalOpen, setAmazonModalOpen] = useState(false);
  const [importerOpen, setImporterOpen] = useState(false);
  const [agingModalOpen, setAgingModalOpen] = useState(false);
  const [editModalItem, setEditModalItem] = useState(null);
  const [editModalTab, setEditModalTab] = useState('financial');
  const [editModalFixGuide, setEditModalFixGuide] = useState(null);
  const [editModalHighlightCodes, setEditModalHighlightCodes] = useState([]);
  const [copyModalItem, setCopyModalItem] = useState(null);
  const [copyModalFromEdit, setCopyModalFromEdit] = useState(false);
  const [copyModalHasDraft, setCopyModalHasDraft] = useState(false);
  const [editSyncVersion, setEditSyncVersion] = useState(0);
  const [queryEditModal, setQueryEditModal] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [pendingDeleteId, setPendingDeleteId] = useState(null);
  const [delistDismissed, setDelistDismissed] = useState(false);
  const [viewingInvoice, setViewingInvoice] = useState(null); // { invoiceRef, invoiceId }
  const deepLinkReqIdRef = useRef(0);

  useEffect(() => {
    return () => {
      deepLinkReqIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!pendingCommandAction) return;
    if (pendingCommandAction.type === 'open_add_invoice') {
      setModalOpen(true);
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'open_amazon_modal') {
      setAmazonModalOpen(true);
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'open_importer') {
      setImporterOpen(true);
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'open_reprice_engine') {
      setAgingModalOpen(true);
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'open_edit_item' && pendingCommandAction.item) {
      deepLinkReqIdRef.current += 1;
      setEditModalTab('financial');
      setEditModalFixGuide(null);
      setEditModalHighlightCodes([]);
      setEditModalItem(pendingCommandAction.item);
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'open_item_tab' && pendingCommandAction.item_id) {
      const targetId = pendingCommandAction.item_id;
      const targetTab = pendingCommandAction.tab || 'readiness';
      const targetFixGuide = pendingCommandAction.initialFixGuide || null;
      const targetHighlightCodes = Array.isArray(pendingCommandAction.highlightDeductionCodes)
        ? pendingCommandAction.highlightDeductionCodes
        : [];
      const found = items.find(it => it.id === targetId);
      const reqId = ++deepLinkReqIdRef.current;
      if (found) {
        setEditModalTab(targetTab);
        setEditModalFixGuide(targetFixGuide);
        setEditModalHighlightCodes(targetHighlightCodes);
        setEditModalItem(found);
      } else {
        getItem(targetId)
          .then(res => {
            if (reqId !== deepLinkReqIdRef.current) return;
            const hydrated = unwrapHydratedItemResponse(res);
            if (!hydrated) {
              setActionError('Failed to open item: incomplete item record returned.');
              return;
            }
            setEditModalTab(targetTab);
            setEditModalFixGuide(targetFixGuide);
            setEditModalHighlightCodes(targetHighlightCodes);
            setEditModalItem(hydrated);
          })
          .catch(err => {
            if (reqId !== deepLinkReqIdRef.current) return;
            setActionError(`Failed to open item: ${err?.message || 'Unable to load item details.'}`);
          });
      }
      setPendingCommandAction(null);
    } else if (pendingCommandAction.type === 'select_bulk_items' && Array.isArray(pendingCommandAction.item_ids)) {
      setSelectedIds(pendingCommandAction.item_ids.slice(0, 100));
      setPendingCommandAction(null);
    }
  }, [pendingCommandAction, setPendingCommandAction, items]);

  const displayItems = useMemo(() =>
    sortedItems.filter(it => {
      if (it.status === 'Sold') return false;
      if (dataHealthFilter === 'completeness_poor') {
        const c = completenessMap?.[it.id];
        return Boolean(c && c.score < 60);
      }
      if (dataHealthFilter === 'completeness_needs_work') {
        const c = completenessMap?.[it.id];
        return Boolean(c && c.score >= 60 && c.score < 75);
      }
      return matchesDataHealthFilter(it, dataHealthFilter);
    }),
    [sortedItems, dataHealthFilter, completenessMap]
  );

  const hasActiveFilters = Boolean(
    (search && search.trim() !== '') ||
    (statusFilter && statusFilter !== '' && statusFilter !== 'All') ||
    (categoryFilter && categoryFilter !== 'All') ||
    (listingFormatFilter && listingFormatFilter !== 'All') ||
    (prepStatusFilter && prepStatusFilter !== 'All') ||
    (sourceTypeFilter && sourceTypeFilter !== 'All') ||
    (dataHealthFilter && dataHealthFilter !== 'All') ||
    (channelFilter && channelFilter !== 'All')
  );

  const handleResetFilters = useCallback(() => {
    setSearch('');
    setStatusFilter('');
    setCategoryFilter('All');
    setListingFormatFilter('All');
    setPrepStatusFilter?.('All');
    setSourceTypeFilter?.('All');
    setDataHealthFilter?.('All');
    setChannelFilter?.('All');
  }, [
    setSearch,
    setStatusFilter,
    setCategoryFilter,
    setListingFormatFilter,
    setPrepStatusFilter,
    setSourceTypeFilter,
    setDataHealthFilter,
    setChannelFilter
  ]);

  // Header totals & summary calculations (explicitly distinguish Filtered vs All Inventory)
  const activeItems = useMemo(() =>
    items.filter(it => it.status === 'Available' || it.status === 'Listed' || it.status === 'Draft'),
    [items]
  );

  const filteredActiveItems = useMemo(() =>
    displayItems.filter(it => it.status === 'Available' || it.status === 'Listed' || it.status === 'Draft'),
    [displayItems]
  );

  const globalCost = useMemo(() => {
    if (portfolioKpis?.total_landed_cost != null) {
      return portfolioKpis.total_landed_cost;
    }
    return activeItems.reduce((s, it) => s + (Number(it.true_total_cost) || 0), 0);
  }, [portfolioKpis, activeItems]);

  const globalListValue = useMemo(() => {
    if (portfolioKpis?.total_list_value != null) {
      return portfolioKpis.total_list_value;
    }
    return activeItems.reduce((s, it) => s + (Number(it.current_list_price) || Number(it.suggested_list_price) || 0), 0);
  }, [portfolioKpis, activeItems]);

  const filteredCost = useMemo(() =>
    filteredActiveItems.reduce((s, it) => s + (Number(it.true_total_cost) || 0), 0),
    [filteredActiveItems]
  );

  const filteredListValue = useMemo(() =>
    filteredActiveItems.reduce((s, it) => s + (Number(it.current_list_price) || Number(it.suggested_list_price) || 0), 0),
    [filteredActiveItems]
  );

  const totalCost = hasActiveFilters ? filteredCost : globalCost;
  const totalListValue = hasActiveFilters ? filteredListValue : globalListValue;

  const { totalPotentialProfit, overallMargin } = useMemo(() => {
    const scopeItems = hasActiveFilters ? filteredActiveItems : activeItems;
    let profit = 0;
    scopeItems.forEach(it => {
      const feeData = computeFeeBreakdown(it);
      profit += feeData.netProfit;
    });
    const margin = totalListValue > 0 ? (profit / totalListValue) : 0;
    return {
      totalPotentialProfit: profit,
      overallMargin: margin
    };
  }, [hasActiveFilters, filteredActiveItems, activeItems, totalListValue]);

  const delistPendingItems = items.filter(it => it.status === 'delist_pending');

  // --- Actions ---
  const handleDelete = (id) => {
    setPendingDeleteId(id);
  };

  const handleConfirmDelete = async () => {
    if (!pendingDeleteId) return;
    const id = pendingDeleteId;
    setDeleting(id);
    setActionError('');
    try {
      await deleteItem(id);
      setPendingDeleteId(null);
      refreshAll();
    } catch (e) {
      setActionError(`Delete failed: ${e.message}`);
    } finally {
      setDeleting(null);
    }
  };

  const handleMarkSold = (item) => {
    setPendingSaleItem(item);
    if (onNavigate) {
      onNavigate('sales');
    } else {
      window.history.pushState({}, '', '/outpost/sales');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const handleOpenQueryEdit = (item, onConfirm) => {
    const q = cleanEbaySearchQuery(item.item_name, item.athlete_person, item.authenticator);
    setQueryEditModal({ item, query: q, onConfirm });
  };

  const handleConfirmSearch = (item, query) => {
    if (queryEditModal?.onConfirm) {
      queryEditModal.onConfirm(query);
    }
  };

  const handleUpdateItemSync = async (item) => {
    if (item.ebay_listing_id) {
      setPullDiffItem(item);
      return;
    }
    try {
      let updatedData = null;
      const res = await getItem(item.id);
      if (res?.item) {
        updatedData = res.item;
      }
      if (updatedData) {
        updateItemLocal(item.id, updatedData);
        setSyncResult({ ok: true, msg: `Refreshed "${item.item_name || 'Item'}".` });
      } else {
        setSyncResult({ ok: true, msg: 'Item refreshed.' });
      }
    } catch (err) {
      setSyncResult({ ok: false, msg: err.message || 'Failed to refresh item.' });
    } finally {
      setTimeout(() => setSyncResult(null), 4000);
    }
  };

  const [pendingCertPrompt, setPendingCertPrompt] = useState(null);

  const handleToggleCertVerified = async (item, targetStatus) => {
    try {
      const isVerified = typeof targetStatus === 'boolean' ? targetStatus : !item.cert_verified;
      await updateItem(item.id, { cert_verified: isVerified });
      const currentAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes || '{}') : (item.attributes || {});
      updateItemLocal(item.id, {
        cert_verified: isVerified,
        attributes: {
          ...currentAttrs,
          cert_verified: isVerified,
          cert_verified_at: isVerified ? new Date().toISOString() : null
        }
      });
      setSyncResult({
        ok: true,
        msg: isVerified
          ? `Marked certificate as Verified for "${item.item_name || 'Item'}".`
          : `Marked certificate as Unverified / Not Found for "${item.item_name || 'Item'}".`
      });
      setTimeout(() => setSyncResult(null), 3500);
    } catch (err) {
      console.error('Failed to update certificate verification status:', err);
      setSyncResult({ ok: false, msg: 'Failed to update certificate status.' });
      setTimeout(() => setSyncResult(null), 4000);
    }
  };

  const handleModalItemUpdated = useCallback((id, patch, meta) => {
    updateItemLocal(id, patch);
    setEditModalItem(prev => (prev?.id === id ? { ...prev, ...patch } : prev));
    if (meta?.bundleChanged) {
      fetchItems();
    }
    if (patch?.status === 'Sold' && !meta?.fromEbaySync && !meta?.sale) {
      const fullItem = items.find(it => it.id === id);
      handleMarkSold(fullItem ? { ...fullItem, ...patch } : { id, ...patch });
    } else if (patch?.status === 'Listed' && (patch?.ebay_listing_id || meta?.fromEbaySync)) {
      setStatusFilter('Listed');
    }
  }, [updateItemLocal, fetchItems, items, setStatusFilter]);

  const handleItemLocalUpdate = useCallback((id, patch, meta) => {
    updateItemLocal(id, patch);
    if (patch?.status === 'Listed' && (patch?.ebay_listing_id || meta?.fromEbaySync)) {
      setStatusFilter('Listed');
    }
  }, [updateItemLocal, setStatusFilter]);

  return (
    <div className="w-full flex-1 flex flex-col min-h-0 space-y-1.5">
      {pendingCertPrompt && (
        <div className="bg-slate-900 border border-cyan-500/40 rounded-xl p-3 shadow-2xl flex flex-wrap items-center justify-between gap-3 animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-2.5 text-xs text-slate-200 min-w-0">
            <Shield className="w-4 h-4 text-cyan-400 flex-shrink-0" />
            <div className="flex flex-col sm:flex-row sm:items-center sm:gap-2">
              <span className="truncate">
                Official lookup opened for <strong className="text-cyan-300 font-mono">{pendingCertPrompt.item.authenticator || 'Cert'} #{pendingCertPrompt.item.cert_number}</strong>:
              </span>
              <span className="text-slate-400 text-[11px]">Did the official database find and verify this certificate?</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
            <button
              onClick={() => {
                handleToggleCertVerified(pendingCertPrompt.item, true);
                setPendingCertPrompt(null);
              }}
              className="px-2.5 py-1 text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg shadow-sm flex items-center gap-1 transition-all cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Verified ✓</span>
            </button>
            <button
              onClick={() => {
                handleToggleCertVerified(pendingCertPrompt.item, false);
                setPendingCertPrompt(null);
              }}
              className="px-2.5 py-1 text-xs font-bold bg-slate-800 hover:bg-rose-950/60 text-slate-300 hover:text-rose-300 border border-slate-700 hover:border-rose-500/40 rounded-lg flex items-center gap-1 transition-all cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>Not Found / Unverified</span>
            </button>
            <button
              type="button"
              onClick={() => setPendingCertPrompt(null)}
              aria-label="Dismiss certificate verification prompt"
              className="p-1 text-slate-400 hover:text-slate-200 rounded cursor-pointer"
              title="Dismiss prompt"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      {/* Unified Command & Filter Bar */}
      <InventoryCommandBar
        viewMode={viewMode}
        setViewMode={setViewMode}
        search={search}
        setSearch={setSearch}
        categoryFilter={categoryFilter}
        setCategoryFilter={setCategoryFilter}
        categoryOptions={categoryOptions}
        listingFormatFilter={listingFormatFilter}
        setListingFormatFilter={setListingFormatFilter}
        prepStatusFilter={prepStatusFilter}
        setPrepStatusFilter={setPrepStatusFilter}
        sourceTypeFilter={sourceTypeFilter}
        setSourceTypeFilter={setSourceTypeFilter}
        dataHealthFilter={dataHealthFilter}
        setDataHealthFilter={setDataHealthFilter}
        channelFilter={channelFilter}
        setChannelFilter={setChannelFilter}
        sortPreset={sortPreset}
        applySortPreset={applySortPreset}
        statusFilter={statusFilter}
        setStatusFilter={setStatusFilter}
        statusCounts={statusCounts}
        listedCounts={listedCounts}
        totalCount={pagination.total}
        showMetrics={showMetrics}
        setShowMetrics={setShowMetrics}
        userSettings={userSettings}
        setUserSettings={setUserSettings}
        loading={loading}
        onRefresh={refreshAll}
        onOpenAddInvoice={() => setModalOpen(true)}
        onOpenAmazonModal={() => setAmazonModalOpen(true)}
        onOpenImporter={() => setImporterOpen(true)}
        activeCount={hasActiveFilters ? filteredActiveItems.length : activeItems.length}
        isFiltered={hasActiveFilters}
        totalCost={totalCost}
        totalListValue={totalListValue}
        globalCost={globalCost}
        globalListValue={globalListValue}
        totalPotentialProfit={totalPotentialProfit}
        overallMargin={overallMargin}
        onSyncEbay={handleSyncEbayWithToast}
        syncing={ebaySyncing}
        onOpenSoldMatcher={() => setSoldMatcherOpen(true)}
        onOpenAgingMarkdown={() => setAgingModalOpen(true)}
      />

      {/* eBay Sync result toast */}
      {syncResult && (
        <div className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs border flex-shrink-0 ${
          syncResult.ok
            ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
            : 'bg-red-950/40 border-red-500/30 text-red-400'
        }`}>
          {syncResult.ok
            ? <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0 text-emerald-400" />
            : <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 text-red-400" />}
          <span>{syncResult.msg}</span>
        </div>
      )}

      {/* Expanded Metrics Strip (Collapsible) */}
      {showMetrics && <InventoryMetricsStrip items={hasActiveFilters ? displayItems : items} isFiltered={hasActiveFilters} />}

      {/* Saved Filter Views */}
      <SavedViewsBar
        userSettings={userSettings}
        setUserSettings={setUserSettings}
        currentFilters={{ statusFilter, prepStatusFilter, sourceTypeFilter, dataHealthFilter, sortPreset }}
        onApplyView={(f) => {
          if (f.statusFilter !== undefined) setStatusFilter(f.statusFilter);
          if (f.prepStatusFilter !== undefined) setPrepStatusFilter(f.prepStatusFilter);
          if (f.sourceTypeFilter !== undefined) setSourceTypeFilter(f.sourceTypeFilter);
          if (f.dataHealthFilter !== undefined) setDataHealthFilter(f.dataHealthFilter);
          if (f.sortPreset !== undefined) applySortPreset(f.sortPreset);
        }}
      />

      {/* Bulk Action Bar (shown when 1+ rows selected) */}
      <BulkActionBar
        selectedIds={selectedIds}
        onClearSelection={() => setSelectedIds([])}
        onApplied={() => fetchItems(pagination.page)}
      />

      {/* Delist Pending Alert - shown when eBay webhook fires ITEM_SOLD */}
      {!delistDismissed && delistPendingItems.length > 0 && (
        <DelistPendingAlert
          items={delistPendingItems}
          onResolved={(itemId) => updateItemLocal(itemId, { status: 'Sold' })}
          onDismiss={() => setDelistDismissed(true)}
        />
      )}

      {(error || actionError) && (
        <div className="p-2 bg-red-950/40 border border-red-500/30 rounded-xl text-red-400 text-xs flex items-center justify-between gap-2 flex-shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{actionError || error}</span>
          </div>
          {actionError && (
            <button
              type="button"
              onClick={() => setActionError('')}
              className="p-1 text-red-300 hover:text-white rounded cursor-pointer flex-shrink-0"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Main Grid / Cards Container */}
      <div className="flex-1 flex flex-col min-h-0 relative">
        {loading && items.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-slate-400 glass-card rounded-2xl border border-slate-800">
            <Loader2 className="w-8 h-8 animate-spin text-amber-400 mb-3" />
            <p className="text-sm font-semibold text-slate-300">Loading Inventory &amp; Pricing...</p>
          </div>
        ) : viewMode === 'table' ? (
          <InventoryDataGrid
            items={displayItems}
            hasActiveFilters={hasActiveFilters}
            onResetFilters={handleResetFilters}
            pagination={pagination}
            onPageChange={fetchItems}
            sortConfig={sortConfig}
            onSort={handleSort}
            categoryOptions={categoryOptions}
            platformOptions={platformOptions}
            deleting={deleting}
            onUpdateItem={handleItemLocalUpdate}
            onDelete={handleDelete}
            onOpenEditModal={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('financial'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
            onOpenQuickEdit={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('financial'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
            onOpenCopyModal={(it) => {
              setCopyModalFromEdit(false);
              setCopyModalHasDraft(false);
              setCopyModalItem(it);
            }}
            onOpenSaleModal={handleMarkSold}
            onOpenListingIdModal={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('listing'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
            onMarkSold={handleMarkSold}
            onOpenInvoiceModal={(ref, id) => setViewingInvoice({ invoiceRef: ref, invoiceId: id })}
            onUpdateItemSync={handleUpdateItemSync}
            onVerifyCert={handleToggleCertVerified}
            onPromptCertVerify={(item, url) => setPendingCertPrompt({ item, url })}
            onActionError={setActionError}
            selectedIds={selectedIds}
            onToggleSelectRow={handleToggleSelectRow}
            onToggleSelectAll={handleToggleSelectAll}
            userSettings={userSettings}
            setUserSettings={setUserSettings}
          />
        ) : (
          <PricingCardGrid
            items={displayItems}
            hasActiveFilters={hasActiveFilters}
            onResetFilters={handleResetFilters}
            pagination={pagination}
            onPageChange={fetchItems}
            onOpenCopyModal={(it) => {
              setCopyModalFromEdit(false);
              setCopyModalHasDraft(false);
              setCopyModalItem(it);
            }}
            onOpenQueryEdit={handleOpenQueryEdit}
            onItemUpdated={handleItemLocalUpdate}
            onOpenQuickEdit={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('financial'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
            onOpenEditModal={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('financial'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
            onOpenListingIdModal={(it) => { deepLinkReqIdRef.current += 1; setEditModalTab('listing'); setEditModalFixGuide(null); setEditModalHighlightCodes([]); setEditModalItem(it); }}
          />
        )}
      </div>

      {/* Modals */}
      <AddInvoiceModal
        isOpen={modalOpen}
        platforms={platforms}
        onClose={() => setModalOpen(false)}
        onCreated={() => fetchItems(1)}
      />
      <ViewInvoiceModal
        isOpen={Boolean(viewingInvoice)}
        invoiceRef={viewingInvoice?.invoiceRef}
        invoiceId={viewingInvoice?.invoiceId}
        onClose={() => setViewingInvoice(null)}
      />
      <AmazonItemModal
        isOpen={amazonModalOpen}
        platforms={platforms}
        onClose={() => setAmazonModalOpen(false)}
        onCreated={() => fetchItems(1)}
      />
      <SpreadsheetImporterModal
        isOpen={importerOpen}
        onClose={() => setImporterOpen(false)}
        onImportSuccess={() => fetchItems(1)}
      />
      <EditItemModal
        isOpen={Boolean(editModalItem)}
        item={editModalItem}
        initialTab={editModalTab}
        initialFixGuide={editModalFixGuide}
        highlightDeductionCodes={editModalHighlightCodes}
        syncSettings={syncSettings}
        categoryOptions={categoryOptions}
        platformOptions={platformOptions}
        externalSyncVersion={editSyncVersion}
        suppressEscape={Boolean(copyModalItem)}
        onClose={() => {
          deepLinkReqIdRef.current += 1;
          setEditModalItem(null);
          setEditModalFixGuide(null);
          setEditModalHighlightCodes([]);
        }}
        onOpenCopyModal={(draftItem, hasUnsaved) => {
          setCopyModalFromEdit(true);
          setCopyModalHasDraft(Boolean(hasUnsaved));
          setCopyModalItem(draftItem || editModalItem);
        }}
        onUpdated={handleModalItemUpdated}
      />
      <ListingCopyModal
        isOpen={Boolean(copyModalItem)}
        item={copyModalItem}
        launchedFromEdit={copyModalFromEdit}
        hasUnsavedDraft={copyModalHasDraft}
        onClose={() => {
          setCopyModalItem(null);
          setCopyModalFromEdit(false);
          setCopyModalHasDraft(false);
        }}
        onBackToItemDetails={() => {
          const targetItem = copyModalItem;
          const wasFromEdit = copyModalFromEdit || (editModalItem?.id && targetItem?.id && editModalItem.id === targetItem.id);
          setCopyModalItem(null);
          setCopyModalFromEdit(false);
          setCopyModalHasDraft(false);
          if (!wasFromEdit && targetItem) {
            deepLinkReqIdRef.current += 1;
            setEditModalTab('details');
            setEditModalFixGuide(null);
            setEditModalHighlightCodes([]);
            setEditModalItem(targetItem);
          }
        }}
        onListingCreated={(createdItem) => {
          fetchItems();
          if (createdItem?.id) {
            handleModalItemUpdated(createdItem.id, createdItem);
            setCopyModalItem(prev => (prev?.id === createdItem.id ? { ...prev, ...createdItem } : prev));
            setCopyModalHasDraft(false);
            setEditSyncVersion(v => v + 1);
          }
        }}
        onItemUpdated={(updated) => {
          handleModalItemUpdated(updated.id, updated);
          setCopyModalItem(prev => (prev?.id === updated.id ? { ...prev, ...updated } : prev));
          setCopyModalHasDraft(false);
          setEditSyncVersion(v => v + 1);
        }}
      />
      <QueryEditModal
        queryEditModal={queryEditModal}
        setQueryEditModal={setQueryEditModal}
        onConfirmSearch={handleConfirmSearch}
      />
      <SoldEbayVineMatcherModal
        isOpen={soldMatcherOpen}
        onClose={() => setSoldMatcherOpen(false)}
        onMatched={refreshAll}
      />
      <AgingMarkdownModal
        isOpen={agingModalOpen}
        onClose={() => setAgingModalOpen(false)}
        onApplied={() => {
          refreshAll();
        }}
      />
      <ConfirmModal
        isOpen={Boolean(pendingDeleteId)}
        title="Delete Inventory Item"
        message="Are you sure you want to completely delete this item? This action will remove the item record, image links, and specs."
        confirmLabel="Delete Item"
        variant="danger"
        loading={Boolean(deleting)}
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDeleteId(null)}
      />
      <ReconcileQueueModal
        isOpen={reconcileOpen}
        onClose={() => setReconcileOpen(false)}
        onApplied={() => refreshAll()}
      />
      <SyncDiffModal
        isOpen={Boolean(pullDiffItem)}
        item={pullDiffItem}
        direction="pull"
        onClose={() => setPullDiffItem(null)}
        onApplied={(res) => {
          if (res?.item && pullDiffItem?.id) {
            updateItemLocal(pullDiffItem.id, res.item);
          }
          setSyncResult({ ok: true, msg: res?.message || 'Pulled from eBay.' });
          setTimeout(() => setSyncResult(null), 5000);
        }}
      />
    </div>
  );
}
