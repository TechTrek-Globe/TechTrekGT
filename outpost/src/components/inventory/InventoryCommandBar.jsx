import React, { useRef, useEffect, useState } from 'react';
import {
  Search, X, UploadCloud, Tag, Package, RefreshCw,
  TableProperties, LayoutGrid, Sparkles, TrendingDown,
  Columns3, Check, SlidersHorizontal, Plus, Bookmark, ChevronDown
} from 'lucide-react';
import { SortPresetDropdown } from './SortPresetDropdown';
import { ALL_STATUSES, LISTING_FORMATS } from '../../utils/constants';
import { PREP_STATUSES } from '../../utils/itemCategories';
import {
  DEFAULT_COLUMNS,
  COLUMN_PRESETS,
  BUILT_IN_SAVED_VIEWS,
  saveUserSettings
} from '../../utils/userSettings';
import { selectStatusCounts, selectPortfolioValue } from '../../utils/canonicalMetrics';
import { PLAIN_ENGLISH_LABELS, PLAIN_ENGLISH_TOOLTIPS } from '../../utils/plainEnglishCopy';
import { fmtCurrency, formatPercent } from '../../utils/formulaPreview';

const PRIMARY_STATUS_TABS = [
  { id: '', label: 'All', countKey: 'all' },
  { id: 'Listed', label: 'Listed', countKey: 'listed' },
  { id: 'Available', label: 'Available', countKey: 'available' },
  { id: 'Draft', label: 'Drafts', countKey: 'draft' },
  { id: 'Kept for Self', label: 'Kept for self', countKey: 'keptForSelf' }
];

const QUICK_HEALTH_CHIPS = [
  { id: 'ready_to_list', label: 'Ready to List', filters: { statusFilter: 'Available', prepStatusFilter: 'Ready to List', sourceTypeFilter: 'All', dataHealthFilter: 'All' } },
  { id: 'not_ready', label: 'Not 6/6 Ready', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'not_ready' } },
  { id: 'missing_photo', label: PLAIN_ENGLISH_LABELS.photoCountGaps, filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'missing_photo' } },
  { id: 'below_floor', label: PLAIN_ENGLISH_LABELS.belowBreakEven, filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'below_floor' } },
  { id: 'missing_cert', label: 'Missing Cert #', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'missing_cert' } },
  { id: 'no_ebay_link', label: 'No eBay Link', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'no_ebay_link' } }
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
  const filtersMenuRef = useRef(null);
  const actionsMenuRef = useRef(null);

  const [columnsOpen, setColumnsOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [addingView, setAddingView] = useState(false);
  const [viewName, setViewName] = useState('');
  const [activeViewId, setActiveViewId] = useState('');

  useEffect(() => {
    const handlePointerDown = (e) => {
      if (columnsOpen && columnsMenuRef.current && !columnsMenuRef.current.contains(e.target)) setColumnsOpen(false);
      if (filtersOpen && filtersMenuRef.current && !filtersMenuRef.current.contains(e.target)) setFiltersOpen(false);
      if (actionsOpen && actionsMenuRef.current && !actionsMenuRef.current.contains(e.target)) setActionsOpen(false);
    };
    const handleEsc = (e) => {
      if (e.key === 'Escape') {
        setColumnsOpen(false);
        setFiltersOpen(false);
        setActionsOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [columnsOpen, filtersOpen, actionsOpen]);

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

  const counts = selectStatusCounts(statusCounts, totalCount);
  const overflowCount = counts.unsold + counts.returned;
  const customViews = Array.isArray(userSettings?.savedViews) ? userSettings.savedViews : [];

  const activeFilterCount = [
    categoryFilter && categoryFilter !== 'All',
    listingFormatFilter && listingFormatFilter !== 'All',
    prepStatusFilter && prepStatusFilter !== 'All',
    sourceTypeFilter && sourceTypeFilter !== 'All',
    dataHealthFilter && dataHealthFilter !== 'All',
    channelFilter && channelFilter !== 'All'
  ].filter(Boolean).length;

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
    DEFAULT_COLUMNS.forEach(c => { nextVis[c.key] = preset.columns.includes(c.key); });
    const updated = saveUserSettings({ ...userSettings, columnVisibility: nextVis });
    setUserSettings?.(updated);
  };

  const applyViewFilters = (filters = {}) => {
    if (filters.statusFilter !== undefined) setStatusFilter(filters.statusFilter);
    if (filters.prepStatusFilter !== undefined) setPrepStatusFilter?.(filters.prepStatusFilter);
    if (filters.sourceTypeFilter !== undefined) setSourceTypeFilter?.(filters.sourceTypeFilter);
    if (filters.dataHealthFilter !== undefined) setDataHealthFilter?.(filters.dataHealthFilter);
    if (filters.sortPreset !== undefined) applySortPreset?.(filters.sortPreset);
  };

  const handleResetFilters = () => {
    setActiveViewId('');
    setCategoryFilter('All');
    setListingFormatFilter('All');
    setPrepStatusFilter?.('All');
    setSourceTypeFilter?.('All');
    setDataHealthFilter?.('All');
    setChannelFilter?.('All');
    applySortPreset?.('default');
  };

  const handleSaveView = (e) => {
    e.preventDefault();
    const label = viewName.trim();
    if (!label || !userSettings) return;
    const nextView = {
      id: `view-${Date.now()}`,
      label: label.slice(0, 40),
      filters: { statusFilter, prepStatusFilter, sourceTypeFilter, dataHealthFilter, sortPreset }
    };
    const updated = saveUserSettings({ ...userSettings, savedViews: [...customViews, nextView] });
    setUserSettings?.(updated);
    setViewName('');
    setAddingView(false);
    setActiveViewId(nextView.id);
  };

  const handleDeleteCustomView = (id, e) => {
    e.stopPropagation();
    if (!userSettings) return;
    const updated = saveUserSettings({ ...userSettings, savedViews: customViews.filter(v => v.id !== id) });
    setUserSettings?.(updated);
    if (activeViewId === id) setActiveViewId('');
  };

  const portfolio = selectPortfolioValue({
    enrichedKpis: { total_landed_cost: globalCost ?? totalCost, total_list_value: globalListValue ?? totalListValue },
    isFiltered,
    filteredCost: totalCost,
    filteredListValue: totalListValue,
    filteredCount: activeCount
  });

  const navigateInApp = (path) => {
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  return (
    <div
      data-testid="inventory-control-band"
      className="flex flex-col gap-1 flex-shrink-0 bg-slate-900/75 px-2.5 py-1.5 rounded-xl border border-slate-800/80 backdrop-blur-sm"
    >
      {/* Row 1: Primary controls (~34px) */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {/* Left: Search + Status Chips + Unified Filters Popover + Sort */}
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <div className="relative w-full sm:w-[168px]">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
            <input
              ref={searchInputRef}
              id="inventory-search"
              type="text"
              aria-label="Search inventory"
              className="w-full bg-slate-950 border border-slate-700/80 rounded-lg pl-8 pr-6 py-1 text-xs text-slate-100 placeholder-slate-400 outline-none focus:border-amber-500 transition-colors"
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
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 p-0.5 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Single canonical Status Chips (replaces duplicate status dropdown) */}
          <div className="flex items-center bg-slate-950/90 p-0.5 rounded-lg border border-slate-800/80 text-xs overflow-x-auto max-w-full flex-nowrap">
            {PRIMARY_STATUS_TABS.map(tab => {
              const isActive = statusFilter === tab.id;
              const count = counts[tab.countKey] ?? 0;
              return (
                <button
                  key={tab.id || 'all'}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  title={tab.id === 'Draft' ? counts.basis : `Filter inventory by ${tab.label}`}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-semibold transition-all flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                    isActive
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className={`px-1 rounded-full text-[10px] font-mono font-bold ${
                    isActive ? 'bg-amber-500/30 text-amber-200' : 'bg-slate-800 text-slate-400'
                  }`}>
                    {count}
                  </span>
                  {tab.id === 'Listed' && listedCounts?.listed_without_ebay_id > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigateInApp('/outpost/attention?rule=listed_without_ebay_id');
                      }}
                      className="px-1 rounded text-[9px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40 hover:bg-amber-500/30 cursor-pointer"
                      title={`${listedCounts.listed_without_ebay_id} listed without eBay ID (click to view in Attention)`}
                    >
                      {listedCounts.listed_without_ebay_id} unlinked
                    </button>
                  )}
                </button>
              );
            })}
            {overflowCount > 0 && (
              <button
                type="button"
                onClick={() => setStatusFilter(counts.unsold > 0 ? 'Unsold' : 'Returned')}
                className={`px-2 py-0.5 rounded-md text-[11px] font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                  statusFilter === 'Unsold' || statusFilter === 'Returned'
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
                title="Unsold and Returned items"
              >
                <span>Other</span>
                <span className="px-1 rounded-full text-[10px] font-mono bg-slate-800 text-slate-400">{overflowCount}</span>
              </button>
            )}
          </div>

          {/* Unified Filters Popover */}
          <div className="relative" ref={filtersMenuRef}>
            <button
              type="button"
              id="inventory-filters-btn"
              onClick={() => setFiltersOpen(v => !v)}
              className={`px-2 py-1 rounded-lg text-[11px] font-semibold border flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                filtersOpen || activeFilterCount > 0
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                  : 'bg-slate-950 text-slate-300 border-slate-700/80 hover:border-slate-600'
              }`}
              aria-expanded={filtersOpen}
              title="Category, format, prep, source, channel, and health filters"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Filters</span>
              {activeFilterCount > 0 && (
                <span className="px-1 rounded-full text-[10px] font-mono font-bold bg-amber-500 text-slate-950">
                  {activeFilterCount}
                </span>
              )}
            </button>

            {filtersOpen && (
              <div className="absolute left-0 top-full mt-1.5 w-80 p-3 rounded-xl bg-slate-950/95 border border-slate-700 shadow-2xl z-50 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Filter Inventory</span>
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="text-[11px] text-amber-400 hover:text-amber-300 font-semibold cursor-pointer"
                  >
                    Reset all
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Category</span>
                    <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Categories</option>
                      {categoryOptions.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Format</span>
                    <select value={listingFormatFilter} onChange={e => setListingFormatFilter(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Formats</option>
                      {LISTING_FORMATS.map(f => <option key={f} value={f}>{f}</option>)}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Prep Status</span>
                    <select id="inventory-prep-filter" value={prepStatusFilter} onChange={e => setPrepStatusFilter?.(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Prep</option>
                      {PREP_STATUSES.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Source</span>
                    <select id="inventory-source-filter" value={sourceTypeFilter} onChange={e => setSourceTypeFilter?.(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Sources</option>
                      <option value="paid">Paid / Non-Vine</option>
                      <option value="vine">Amazon Vine</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Channel</span>
                    <select id="inventory-channel-filter" value={channelFilter} onChange={e => setChannelFilter?.(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Channels</option>
                      <option value="ebay">eBay (Linked)</option>
                      <option value="facebook">Facebook (Tracked)</option>
                      <option value="ebay_only">eBay Only</option>
                      <option value="fb_only">Facebook Only</option>
                      <option value="cross_listed">Cross-Listed (eBay + FB)</option>
                      <option value="fb_active">FB Active / Pickup</option>
                      <option value="fb_needs_delist">FB Needs Delist</option>
                      <option value="unlisted">Unlisted</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[10px] text-slate-400 font-semibold">Item Health</span>
                    <select id="inventory-health-filter" value={dataHealthFilter} onChange={e => setDataHealthFilter?.(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg py-1 px-2 text-xs text-slate-200">
                      <option value="All">All Health</option>
                      <option value="ready">Ready (6/6)</option>
                      <option value="not_ready">Not 6/6 Ready</option>
                      <option value="missing_photo">{PLAIN_ENGLISH_LABELS.photoCountGaps}</option>
                      <option value="missing_cert">Missing Cert #</option>
                      <option value="zero_shipping">Zero Shipping</option>
                      <option value="below_floor">{PLAIN_ENGLISH_LABELS.belowBreakEven}</option>
                      <option value="no_ebay_link">No eBay Link</option>
                      <option value="completeness_poor">Quality &lt; 60 (Poor)</option>
                      <option value="completeness_needs_work">Quality 60-74 (Needs Work)</option>
                    </select>
                  </label>
                </div>

                <div className="border-t border-slate-800 pt-2 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 font-bold">
                    <span className="flex items-center gap-1"><Bookmark className="w-3 h-3 text-amber-400" />Saved Views</span>
                    {!addingView && (
                      <button type="button" onClick={() => setAddingView(true)} className="text-amber-400 hover:text-amber-300 inline-flex items-center gap-0.5 cursor-pointer">
                        <Plus className="w-3 h-3" /> Save Current
                      </button>
                    )}
                  </div>
                  {addingView && (
                    <form onSubmit={handleSaveView} className="flex items-center gap-1">
                      <input
                        type="text"
                        autoFocus
                        value={viewName}
                        onChange={e => setViewName(e.target.value)}
                        placeholder="View name..."
                        className="flex-1 bg-slate-900 border border-amber-500/50 rounded px-2 py-0.5 text-xs text-white outline-none"
                      />
                      <button type="submit" className="px-2 py-0.5 rounded bg-amber-500 text-slate-950 text-[10px] font-bold cursor-pointer">Save</button>
                      <button type="button" onClick={() => setAddingView(false)} className="text-slate-400 hover:text-slate-200 p-0.5 cursor-pointer"><X className="w-3 h-3" /></button>
                    </form>
                  )}
                  <div className="flex flex-wrap gap-1">
                    {BUILT_IN_SAVED_VIEWS.map(v => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => { setActiveViewId(v.id); applyViewFilters(v.filters); setFiltersOpen(false); }}
                        className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border cursor-pointer ${
                          activeViewId === v.id ? 'bg-amber-500/20 border-amber-500/40 text-amber-300' : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-600'
                        }`}
                      >
                        {v.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          <SortPresetDropdown sortPreset={sortPreset} onSelectPreset={applySortPreset} />
        </div>

        {/* Right: View toggle + Columns + Actions Menu + Add Invoice + Refresh */}
        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full justify-start sm:justify-end ml-auto">
          <div className="flex bg-slate-950 rounded-lg p-0.5 border border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-label="Table view"
              className={`px-2 py-0.5 rounded-md font-semibold transition-all text-[11px] flex items-center gap-1 cursor-pointer ${
                viewMode === 'table' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Table View"
            >
              <TableProperties className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Table</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('pricing')}
              aria-label="Pricing cards view"
              className={`px-2 py-0.5 rounded-md font-semibold transition-all text-[11px] flex items-center gap-1 cursor-pointer ${
                viewMode === 'pricing' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Pricing Cards View"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Cards</span>
            </button>
          </div>

          {userSettings && viewMode === 'table' && (
            <div className="relative" ref={columnsMenuRef}>
              <button
                type="button"
                id="inventory-columns-btn"
                onClick={() => setColumnsOpen(v => !v)}
                className={`px-2 py-1 rounded-lg text-[11px] font-semibold border transition-all flex items-center gap-1 cursor-pointer ${
                  columnsOpen ? 'bg-slate-800 text-amber-400 border-amber-500/40' : 'bg-slate-950 text-slate-300 border-slate-800 hover:text-amber-300'
                }`}
                title="Toggle columns and presets"
              >
                <Columns3 className="w-3.5 h-3.5 text-amber-400/80" />
                <span className="hidden sm:inline">Columns</span>
              </button>
              {columnsOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-68 p-3 rounded-xl bg-slate-950/95 border border-slate-700 shadow-2xl z-50 space-y-2.5">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Presets</p>
                    <div className="grid grid-cols-2 gap-1">
                      {COLUMN_PRESETS.map(preset => (
                        <button key={preset.id} type="button" onClick={() => applyColumnPreset(preset)} className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 hover:bg-amber-500/15 text-slate-200 border border-slate-800 text-left cursor-pointer">
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="border-t border-slate-800 pt-2 max-h-56 overflow-y-auto space-y-0.5 pr-1">
                    {DEFAULT_COLUMNS.filter(c => c.key !== 'actions').map(col => {
                      const isVis = columnVisibility[col.key] !== false;
                      return (
                        <button key={col.key} type="button" onClick={() => toggleColumn(col.key)} className="w-full flex items-center justify-between px-2 py-1 rounded-lg text-xs hover:bg-slate-900 text-slate-200 cursor-pointer">
                          <span>{col.key === 'image' ? 'Item Photo' : col.label}</span>
                          <span className={`w-4 h-4 rounded flex items-center justify-center border ${isVis ? 'bg-amber-500 border-amber-400 text-slate-950' : 'bg-slate-900 border-slate-700 text-transparent'}`}>
                            <Check className="w-3 h-3" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Compact Tools Menu (Import, Amazon, Reconcile, Match Sold, Reprice) */}
          <div className="relative" ref={actionsMenuRef}>
            <button
              type="button"
              onClick={() => setActionsOpen(v => !v)}
              className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <span>Tools</span>
              <ChevronDown className="w-3 h-3" />
            </button>
            {actionsOpen && (
              <div className="absolute right-0 top-full mt-1.5 w-48 p-1.5 rounded-xl bg-slate-950/95 border border-slate-700 shadow-2xl z-50 text-xs space-y-0.5">
                <button type="button" onClick={() => { setActionsOpen(false); onOpenImporter?.(); }} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-slate-200 hover:bg-slate-800 cursor-pointer">
                  <UploadCloud className="w-3.5 h-3.5 text-slate-300" /> Import Sheet
                </button>
                <button type="button" onClick={() => { setActionsOpen(false); onOpenAmazonModal?.(); }} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-amber-300 hover:bg-slate-800 cursor-pointer">
                  <Tag className="w-3.5 h-3.5 text-[#ff9900]" /> Add from Amazon
                </button>
                <button type="button" id="sync-ebay-sales-btn" onClick={() => { setActionsOpen(false); onSyncEbay?.(); }} disabled={syncing || loading} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-blue-300 hover:bg-slate-800 disabled:opacity-50 cursor-pointer">
                  <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} /> Reconcile eBay
                </button>
                {onOpenSoldMatcher && (
                  <button type="button" id="match-sold-ebay-btn" onClick={() => { setActionsOpen(false); onOpenSoldMatcher(); }} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-amber-300 hover:bg-slate-800 cursor-pointer">
                    <Sparkles className="w-3.5 h-3.5 text-amber-400" /> Match Sold Orders
                  </button>
                )}
                {onOpenAgingMarkdown && (
                  <button type="button" id="reprice-markdown-btn" onClick={() => { setActionsOpen(false); onOpenAgingMarkdown(); }} className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-amber-300 hover:bg-slate-800 cursor-pointer">
                    <TrendingDown className="w-3.5 h-3.5 text-amber-400" /> Reprice Aging
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenAddInvoice}
            aria-label="Add invoice"
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1 shadow-sm transition-all cursor-pointer whitespace-nowrap"
          >
            <Package className="w-3.5 h-3.5" />
            <span>+ Invoice</span>
          </button>

          <button
            type="button"
            id="refresh-btn"
            onClick={onRefresh}
            aria-label="Refresh inventory"
            className="w-7 h-7 rounded-lg border border-slate-700 flex items-center justify-center text-slate-400 hover:text-amber-400 hover:border-amber-500/40 transition-all flex-shrink-0 cursor-pointer"
            title="Refresh inventory"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Row 2: Quick Item Health / Saved Views chips + Single basis-labeled inline telemetry (~24px) */}
      <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
        <div className="flex items-center gap-1 overflow-x-auto min-w-0 flex-nowrap">
          <button
            type="button"
            onClick={handleResetFilters}
            className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border whitespace-nowrap cursor-pointer ${
              !activeViewId && activeFilterCount === 0
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            All Views
          </button>
          {QUICK_HEALTH_CHIPS.map(chip => (
            <button
              key={chip.id}
              type="button"
              onClick={() => {
                if (activeViewId === chip.id) {
                  handleResetFilters();
                  return;
                }
                setActiveViewId(chip.id);
                applyViewFilters(chip.filters);
              }}
              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border whitespace-nowrap cursor-pointer ${
                activeViewId === chip.id
                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {chip.label}
            </button>
          ))}
          {customViews.map(v => (
            <div
              key={v.id}
              onClick={() => { setActiveViewId(v.id); applyViewFilters(v.filters); }}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold border whitespace-nowrap cursor-pointer ${
                activeViewId === v.id
                  ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                  : 'bg-slate-950 border-slate-700 text-slate-300 hover:border-slate-500'
              }`}
            >
              <span>{v.label}</span>
              <button type="button" onClick={(e) => handleDeleteCustomView(v.id, e)} aria-label={`Remove ${v.label}`} className="text-slate-400 hover:text-red-400 cursor-pointer">
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          ))}
        </div>

        {(isFiltered || portfolio.cost > 0 || portfolio.listValue > 0) && (
          <div className="hidden lg:flex items-center gap-1.5 text-[10.5px] flex-shrink-0">
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 text-amber-300 whitespace-nowrap"
              title={`${portfolio.costBasis}: ${PLAIN_ENGLISH_TOOLTIPS.cogs}`}
            >
              <span className="text-amber-300/90">{isFiltered ? 'Filtered Cost' : 'All Inventory Cost'}</span>
              <span className="font-mono font-bold">{fmtCurrency(portfolio.cost)}</span>
            </span>
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-500/10 border border-blue-500/20 text-blue-300 whitespace-nowrap"
              title={portfolio.listValueBasis}
            >
              <span className="text-blue-300/90">{isFiltered ? 'Filtered Asking' : 'All Inventory Asking'}</span>
              <span className="font-mono font-bold">{fmtCurrency(portfolio.listValue)}</span>
            </span>
            <span className="hidden xl:inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 whitespace-nowrap">
              <span className="text-emerald-300/90">{isFiltered ? 'Filtered Profit' : 'Est. Profit'}</span>
              <span className="font-mono font-bold">{fmtCurrency(totalPotentialProfit || 0)}</span>
              <span className="text-emerald-300 font-semibold">({formatPercent(overallMargin || 0, 1)})</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
