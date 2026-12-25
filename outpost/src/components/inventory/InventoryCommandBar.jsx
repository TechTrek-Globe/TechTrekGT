import React, { useRef, useEffect, useState } from 'react';
import {
  Search, X, UploadCloud, Tag, Package,
  RefreshCw, TableProperties, LayoutGrid, Sparkles, TrendingDown, Columns3, Check
} from 'lucide-react';
import { SortPresetDropdown } from './SortPresetDropdown';
import { ALL_STATUSES, LISTING_FORMATS } from '../../utils/constants';
import { PREP_STATUSES } from '../../utils/itemCategories';
import { DEFAULT_COLUMNS, COLUMN_PRESETS, saveUserSettings } from '../../utils/userSettings';
import { fmtCurrency, formatPercent } from '../../utils/formulaPreview';

const STATUS_TABS = [
  { id: '', label: 'All', countKey: 'all' },
  { id: 'Listed', label: 'Listed', countKey: 'Listed' },
  { id: 'Available', label: 'Available', countKey: 'Available' },
  { id: 'Kept for Self', label: 'Kept for self', countKey: 'Kept for Self' },
];

export function InventoryCommandBar({
  viewMode,
  setViewMode,
  search,
  setSearch,
  categoryFilter,
  setCategoryFilter,
  categoryOptions = [],
  listingFormatFilter,
  setListingFormatFilter,
  prepStatusFilter = 'All',
  setPrepStatusFilter,
  sourceTypeFilter = 'All',
  setSourceTypeFilter,
  dataHealthFilter = 'All',
  setDataHealthFilter,
  channelFilter = 'All',
  setChannelFilter,
  sortPreset,
  applySortPreset,
  statusFilter,
  setStatusFilter,
  statusCounts = {},
  listedCounts = null,
  totalCount = 0,
  showMetrics,
  setShowMetrics,
  userSettings,
  setUserSettings,
  loading,
  onRefresh,
  onOpenAddInvoice,
  onOpenAmazonModal,
  onOpenImporter,
  activeCount,
  isFiltered = false,
  totalCost,
  totalListValue,
  globalCost = null,
  globalListValue = null,
  totalPotentialProfit,
  overallMargin,
  onSyncEbay,
  syncing = false,
  onOpenSoldMatcher,
  onOpenAgingMarkdown
}) {
  const searchInputRef = useRef(null);
  const columnsMenuRef = useRef(null);
  const [columnsOpen, setColumnsOpen] = useState(false);

  // Close columns popover on outside click or Escape
  useEffect(() => {
    if (!columnsOpen) return;
    const handlePointerDown = (e) => {
      if (columnsMenuRef.current && !columnsMenuRef.current.contains(e.target)) {
        setColumnsOpen(false);
      }
    };
    const handleEsc = (e) => {
      if (e.key === 'Escape') setColumnsOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [columnsOpen]);

  const columnVisibility = userSettings?.columnVisibility || {};
  const toggleColumn = (colKey) => {
    if (!userSettings) return;
    const nextVis = { ...columnVisibility, [colKey]: columnVisibility[colKey] === false };
    const updated = saveUserSettings({ ...userSettings, columnVisibility: nextVis });
    setUserSettings?.(updated);
  };
  const applyColumnPreset = (preset) => {
    if (!userSettings) return;
    const nextVis = {};
    DEFAULT_COLUMNS.forEach(c => {
      nextVis[c.key] = preset.columns.includes(c.key);
    });
    const updated = saveUserSettings({ ...userSettings, columnVisibility: nextVis });
    setUserSettings?.(updated);
  };
  const hasQuickFilters = (
    (prepStatusFilter && prepStatusFilter !== 'All') ||
    (sourceTypeFilter && sourceTypeFilter !== 'All') ||
    (dataHealthFilter && dataHealthFilter !== 'All') ||
    (channelFilter && channelFilter !== 'All')
  );

  // Focus search on '/' key press
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === '/' && document.activeElement !== searchInputRef.current && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const allCount = Object.keys(statusCounts).length > 0
    ? Object.values(statusCounts).reduce((acc, c) => acc + (Number(c) || 0), 0)
    : totalCount;

  return (
    <div className="flex items-center justify-between gap-2 flex-wrap flex-shrink-0 bg-slate-900/70 px-2.5 py-1.5 rounded-xl border border-slate-800/80 backdrop-blur-sm">
      {/* Left: Title + Search + Status Dropdown + Category Dropdown + Format Dropdown + Sort */}
      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
        <h1 className="text-sm font-black text-white flex items-center gap-1.5 flex-shrink-0 mr-1">
          <Package className="w-4 h-4 text-amber-400" />
          <span>Inventory</span>
        </h1>

        {/* Search Box */}
        <div className="relative w-full sm:w-auto sm:min-w-[140px] sm:max-w-[190px]">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 z-10 pointer-events-none" />
          <input
            ref={searchInputRef}
            id="inventory-search"
            type="text"
            aria-label="Search inventory"
            className="w-full bg-slate-950 border border-slate-700/80 rounded-lg pl-8 pr-6 py-1.5 sm:py-1 text-xs text-slate-100 placeholder-slate-400 outline-none focus:border-amber-500 transition-colors"
            placeholder="Search (/)"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              title="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 p-1 cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Segmented Status Tabs */}
        <div className="flex items-center bg-slate-950/90 p-0.5 rounded-lg border border-slate-800/80 text-xs flex-shrink-0 overflow-x-auto max-w-full flex-nowrap">
          {STATUS_TABS.map(tab => {
            const isActive = statusFilter === tab.id;
            const count = tab.id === '' ? allCount : (statusCounts[tab.countKey] || 0);

            return (
              <button
                key={tab.label}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`px-2.5 py-1 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  isActive
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-sm shadow-amber-500/10'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40 border border-transparent'
                }`}
                title={`Filter inventory by ${tab.label}`}
              >
                <span>{tab.label}</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-bold ${
                  isActive
                    ? 'bg-amber-500/30 text-amber-200 border border-amber-500/50'
                    : 'bg-slate-800/80 text-slate-400 border border-slate-700/50'
                }`}>
                  {count}
                </span>
                {tab.id === 'Listed' && listedCounts?.listed_without_ebay_id > 0 && (
                  <a
                    href="/outpost/attention?rule=listed_without_ebay_id"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      window.history.pushState({}, '', '/outpost/attention?rule=listed_without_ebay_id');
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }}
                    className="px-1 py-0.2 rounded text-[9px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40 hover:bg-amber-500/30"
                    title={(listedCounts.data_warnings || []).map(w => w.message).join(' | ') || `${listedCounts.listed_without_ebay_id} listed without eBay ID`}
                  >
                    {listedCounts.listed_without_ebay_id} unlinked
                  </a>
                )}
              </button>
            );
          })}
        </div>

        {/* Status Filter Dropdown */}
        <select
          id="inventory-status-filter"
          value={statusFilter}
          onChange={e => setStatusFilter(e.target.value)}
          className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
            statusFilter && !STATUS_TABS.some(t => t.id === statusFilter)
              ? 'border-amber-500/50 text-amber-400 font-semibold bg-amber-500/10'
              : 'border-slate-700/80 text-slate-300 focus:border-amber-500'
          }`}
          title="More status filters"
        >
          <option value="">All Status ({allCount})</option>
          {ALL_STATUSES.filter(s => s !== 'Sold').map(s => {
            const count = statusCounts[s] || 0;
            return (
              <option key={s} value={s}>
                {s} ({count})
              </option>
            );
          })}
        </select>

        {/* Category Dropdown */}
        <select
          value={categoryFilter}
          onChange={e => setCategoryFilter(e.target.value)}
          className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
            categoryFilter !== 'All'
              ? 'border-amber-500/50 text-amber-400 font-semibold bg-amber-500/10'
              : 'border-slate-700/80 text-slate-300 focus:border-amber-500'
          }`}
        >
          <option value="All">All Categories</option>
          {categoryOptions.map(c => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>

        {/* Listing Format Filter */}
        <select
          value={listingFormatFilter}
          onChange={e => setListingFormatFilter(e.target.value)}
          className="bg-slate-950 border border-slate-700/80 rounded-lg py-1 px-2 text-xs text-slate-300 outline-none focus:border-amber-500 flex-shrink-0 cursor-pointer hidden 2xl:block"
        >
          <option value="All">All Formats</option>
          {LISTING_FORMATS.map(f => (
            <option key={f} value={f}>{f}</option>
          ))}
        </select>

        {/* Sort Preset Dropdown */}
        <SortPresetDropdown
          sortPreset={sortPreset}
          onSelectPreset={applySortPreset}
        />

        {/* Prep Status Filter */}
        {setPrepStatusFilter && (
          <select
            id="inventory-prep-filter"
            value={prepStatusFilter}
            onChange={e => setPrepStatusFilter(e.target.value)}
            className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
              prepStatusFilter && prepStatusFilter !== 'All'
                ? 'border-amber-500/50 text-amber-400 font-semibold bg-amber-500/10'
                : 'border-slate-700/80 text-slate-300 focus:border-amber-500'
            }`}
            title="Filter by prep workflow status"
          >
            <option value="All">Prep: All</option>
            {PREP_STATUSES.map(p => (
              <option key={p} value={p}>Prep: {p}</option>
            ))}
          </select>
        )}

        {/* Source Type Filter */}
        {setSourceTypeFilter && (
          <select
            id="inventory-source-filter"
            value={sourceTypeFilter}
            onChange={e => setSourceTypeFilter(e.target.value)}
            className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
              sourceTypeFilter && sourceTypeFilter !== 'All'
                ? 'border-teal-500/50 text-teal-300 font-semibold bg-teal-500/10'
                : 'border-slate-700/80 text-slate-300 focus:border-amber-500'
            }`}
            title="Filter by acquisition source"
          >
            <option value="All">Source: All</option>
            <option value="paid">Paid / Non-Vine</option>
            <option value="vine">Amazon Vine</option>
          </select>
        )}

        {/* Data Health / Readiness Filter */}
        {setDataHealthFilter && (
          <select
            id="inventory-health-filter"
            value={dataHealthFilter}
            onChange={e => setDataHealthFilter(e.target.value)}
            className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
              dataHealthFilter && dataHealthFilter !== 'All'
                ? 'border-amber-500/50 text-amber-300 font-semibold bg-amber-500/10'
                : 'border-slate-700/80 text-slate-300 focus:border-amber-500'
            }`}
            title="Filter by listing readiness & data health"
          >
            <option value="All">Health: All</option>
            <option value="ready">Ready (6/6)</option>
            <option value="not_ready">Not 6/6 Ready</option>
            <option value="missing_photo">Missing Photo</option>
            <option value="missing_cert">Missing Cert #</option>
            <option value="zero_shipping">Zero Shipping</option>
            <option value="below_floor">Below Floor</option>
            <option value="no_ebay_link">No eBay Link</option>
            <option value="completeness_poor">Completeness &lt; 60 (Poor)</option>
            <option value="completeness_needs_work">Completeness 60 to 74</option>
          </select>
        )}

        {/* Channel Filter */}
        {setChannelFilter && (
          <select
            id="inventory-channel-filter"
            value={channelFilter}
            onChange={e => setChannelFilter(e.target.value)}
            className={`bg-slate-950 border rounded-lg py-1 px-2 text-xs outline-none transition-colors cursor-pointer flex-shrink-0 ${
              channelFilter && channelFilter !== 'All'
                ? 'border-sky-500/50 text-sky-300 font-semibold bg-sky-500/10'
                : 'border-slate-700/80 text-slate-300 focus:border-sky-500'
            }`}
            title="Filter by selling channel"
          >
            <option value="All">Channel: All</option>
            <option value="ebay">eBay (Linked)</option>
            <option value="facebook">Facebook (Tracked)</option>
            <option value="ebay_only">eBay Only</option>
            <option value="fb_only">Facebook Only</option>
            <option value="cross_listed">Cross-Listed (eBay + FB)</option>
            <option value="fb_active">FB Active / Pickup</option>
            <option value="fb_needs_delist">FB Needs Delist</option>
            <option value="unlisted">Unlisted</option>
          </select>
        )}

        {hasQuickFilters && (
          <button
            type="button"
            onClick={() => {
              setPrepStatusFilter?.('All');
              setSourceTypeFilter?.('All');
              setDataHealthFilter?.('All');
              setChannelFilter?.('All');
            }}
            className="px-2 py-1 rounded-lg text-[11px] font-semibold text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 transition-colors cursor-pointer"
            title="Reset prep, source, and health filters"
          >
            Reset
          </button>
        )}
      </div>

      {/* Right: Inline Telemetry + View Mode + Action Buttons */}
      <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full justify-start sm:justify-end ml-auto">
        {/* Inline Telemetry Badges (Explicitly labeled Filtered vs All Inventory) */}
        {(isFiltered || totalCost > 0 || totalListValue > 0) && (
          <div className="hidden lg:flex flex-wrap items-center gap-1.5 text-[11px] mr-1">
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/20 text-amber-300 font-medium whitespace-nowrap"
              title={isFiltered && globalCost != null ? `All Inventory COGS: ${fmtCurrency(globalCost)}` : 'All Inventory Landed COGS'}
            >
              <span className="text-[10px] text-amber-300/90">{isFiltered ? 'Filtered COGS' : 'All Inventory COGS'}</span>
              <span className="font-bold">{fmtCurrency(totalCost || 0)}</span>
            </span>
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/20 text-blue-300 font-medium whitespace-nowrap"
              title={isFiltered && globalListValue != null ? `All Inventory Value: ${fmtCurrency(globalListValue)}` : 'All Inventory Listed Value'}
            >
              <span className="text-[10px] text-blue-300/90">{isFiltered ? 'Filtered Val' : 'All Inventory Val'}</span>
              <span className="font-bold">{fmtCurrency(totalListValue || 0)}</span>
            </span>
            <span className="hidden xl:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 font-medium whitespace-nowrap">
              <span className="text-[10px] text-emerald-300/90">{isFiltered ? 'Filtered ROI' : 'ROI'}</span>
              <span className="font-bold">{fmtCurrency(totalPotentialProfit || 0)}</span>
              <span className="text-[10px] text-emerald-300 font-semibold">({formatPercent(overallMargin || 0, 1)})</span>
            </span>
          </div>
        )}

        {/* View Mode Toggle */}
        <div className="flex bg-slate-950 rounded-lg p-0.5 border border-slate-800 text-xs">
          <button
            type="button"
            onClick={() => setViewMode('table')}
            aria-label="Table view"
            className={`px-2 py-0.5 rounded-md font-semibold transition-all text-xs flex items-center gap-1 ${
              viewMode === 'table'
                ? 'bg-amber-500 text-slate-950 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
            title="Table View (Rapid inline editing)"
          >
            <TableProperties className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Table</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('pricing')}
            aria-label="Pricing cards view"
            className={`px-2 py-0.5 rounded-md font-semibold transition-all text-xs flex items-center gap-1 ${
              viewMode === 'pricing'
                ? 'bg-amber-500 text-slate-950 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
            title="Pricing Cards View (Comps & fee analytics)"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Cards</span>
          </button>
        </div>

        {/* In-bar Columns Popover */}
        {userSettings && viewMode === 'table' && (
          <div className="relative" ref={columnsMenuRef}>
            <button
              type="button"
              id="inventory-columns-btn"
              onClick={() => setColumnsOpen(v => !v)}
              className={`px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold border transition-all flex items-center gap-1 cursor-pointer ${
                columnsOpen
                  ? 'bg-slate-800 text-amber-400 border-amber-500/40'
                  : 'bg-slate-950 text-slate-300 border-slate-800 hover:text-amber-300'
              }`}
              title="Toggle columns and presets"
            >
              <Columns3 className="w-3.5 h-3.5 text-amber-400/80" />
              <span className="hidden sm:inline">Columns</span>
            </button>

            {columnsOpen && (
              <div className="absolute right-0 top-full mt-2 w-72 p-3 rounded-xl bg-slate-950/95 border border-slate-700/80 shadow-2xl backdrop-blur-md z-50 space-y-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Quick Presets</p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {COLUMN_PRESETS.map(preset => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyColumnPreset(preset)}
                        className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 hover:bg-amber-500/15 text-slate-200 hover:text-amber-300 border border-slate-800 hover:border-amber-500/30 text-left transition-colors cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="border-t border-slate-800 pt-2">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Visible Columns</p>
                  <div className="max-h-56 overflow-y-auto space-y-1 pr-1">
                    {DEFAULT_COLUMNS.filter(c => c.key !== 'actions').map(col => {
                      const isVis = columnVisibility[col.key] !== false;
                      const label = col.key === 'image' ? 'Item Photo' : col.label;
                      return (
                        <button
                          key={col.key}
                          type="button"
                          onClick={() => toggleColumn(col.key)}
                          className="w-full flex items-center justify-between px-2 py-1 rounded-lg text-xs hover:bg-slate-900 text-slate-200 cursor-pointer transition-colors"
                        >
                          <span>{label}</span>
                          <span className={`w-4 h-4 rounded flex items-center justify-center border ${
                            isVis
                              ? 'bg-amber-500 border-amber-400 text-slate-950'
                              : 'bg-slate-900 border-slate-700 text-transparent'
                          }`}>
                            <Check className="w-3 h-3" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        <button
          onClick={() => setShowMetrics(v => !v)}
          className={`px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold border transition-all flex items-center gap-1 cursor-pointer ${
            showMetrics
              ? 'bg-slate-800 text-amber-400 border-amber-500/30'
              : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
          title="Toggle expanded stats analytics"
        >
          Stats {showMetrics ? '▲' : '▼'}
        </button>

        <button
          type="button"
          onClick={onOpenImporter}
          aria-label="Import Excel or CSV sheet"
          className="px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 hover:border-slate-600 flex items-center gap-1 transition-all cursor-pointer whitespace-nowrap"
          title="Import Excel or CSV sheet"
        >
          <UploadCloud className="w-3.5 h-3.5 text-slate-300" />
          <span className="hidden sm:inline">Import</span>
        </button>

        <button
          type="button"
          onClick={onOpenAmazonModal}
          aria-label="Import item directly via Amazon ASIN or Order ID"
          className="px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/20 flex items-center gap-1 transition-all cursor-pointer whitespace-nowrap"
          title="Import item directly via Amazon ASIN / Order ID"
        >
          <Tag className="w-3.5 h-3.5 text-[#ff9900]" />
          <span className="hidden sm:inline">Amazon</span>
        </button>

        <button
          type="button"
          id="sync-ebay-sales-btn"
          onClick={onSyncEbay}
          disabled={syncing || loading}
          aria-label="Reconcile Outpost vs eBay"
          className="px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold bg-blue-500/10 hover:bg-blue-500/20 text-blue-300 border border-blue-500/20 flex items-center gap-1 transition-all disabled:opacity-50 cursor-pointer whitespace-nowrap"
          title="Reconcile Outpost vs eBay (read-only compare & review queue)"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
          <span className="hidden sm:inline">Reconcile</span>
        </button>

        {onOpenSoldMatcher && (
          <button
            type="button"
            id="match-sold-ebay-btn"
            onClick={onOpenSoldMatcher}
            aria-label="Match sold eBay orders to Vine Scout items"
            className="px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1 transition-all cursor-pointer whitespace-nowrap"
            title="Match sold eBay orders to Vine Scout items"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden lg:inline">Match Sold</span>
          </button>
        )}

        {onOpenAgingMarkdown && (
          <button
            type="button"
            id="reprice-markdown-btn"
            onClick={onOpenAgingMarkdown}
            aria-label="Open Reprice Engine"
            className="px-2.5 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-semibold bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1 transition-all cursor-pointer whitespace-nowrap"
            title="Automated Repricing & Aging Inventory Decay Engine"
          >
            <TrendingDown className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden lg:inline">Reprice Engine</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenAddInvoice}
          aria-label="Add invoice"
          className="px-3 py-1.5 sm:py-0.5 min-h-[32px] sm:min-h-0 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 shadow-sm transition-all cursor-pointer whitespace-nowrap"
          title="Add a manual purchase or wholesale invoice"
        >
          <Package className="w-3.5 h-3.5" />
          <span>+ Invoice</span>
        </button>

        <button
          type="button"
          id="refresh-btn"
          onClick={onRefresh}
          aria-label="Refresh inventory"
          className="w-8 h-8 sm:w-6 sm:h-6 rounded-lg border border-slate-700 flex items-center justify-center text-slate-400 hover:text-amber-400 hover:border-amber-500/40 transition-all flex-shrink-0 cursor-pointer"
          title="Refresh inventory"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
    </div>
  );
}
