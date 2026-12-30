import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { getEnrichedItems, getPlatforms, updateItem, getSyncSettings, updateSyncSettings, syncAllEbayItems, getVineScoutCatalog, getAttention, getItemsCompleteness, getPhotoVerificationSummary } from '../utils/auctionApi';
import { getApiUrl } from '../utils/api';
import { getStoredUserSettings, saveUserSettings, sanitizeDensity, DEFAULT_CATEGORIES } from '../utils/userSettings';
import { computeFeeBreakdown } from '../utils/feeEngine';
import { getStatusRank } from '../utils/constants';

const InventoryContext = createContext();

/**
 * InventoryProvider - unified state owner for items, comps, platforms,
 * filters, pagination, sorting, and user settings.
 */
export function InventoryProvider({ children }) {
  // --- Core Data ---
  const [items, setItems] = useState([]);
  const [platforms, setPlatforms] = useState([]);
  const [pagination, setPagination] = useState({ total: 0, page: 1, pages: 1 });

  // --- Filters ---
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [listingFormatFilter, setListingFormatFilter] = useState('All');
  const [listingStatusFilter, setListingStatusFilter] = useState('All');
  const [prepStatusFilter, setPrepStatusFilter] = useState('All');
  const [sourceTypeFilter, setSourceTypeFilter] = useState('All');
  const [dataHealthFilter, setDataHealthFilter] = useState('All');
  const [channelFilter, setChannelFilter] = useState('All');

  // --- Sort & Sort Presets ---
  // sortPreset: 'default' | 'margin-desc' | 'margin-asc' | 'price-desc' | 'price-asc' | 'date-newest' | 'date-oldest' | 'custom'
  const [sortPreset, setSortPreset] = useState('default');
  const [sortConfig, setSortConfig] = useState({ key: 'created_at', direction: 'desc' });

  // --- UI State ---
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pendingSaleItem, setPendingSaleItem] = useState(null);
  const [pendingCommandAction, setPendingCommandAction] = useState(null);
  const [serverStatusCounts, setServerStatusCounts] = useState({});
  const [listedCounts, setListedCounts] = useState(null);
  const [portfolioKpis, setPortfolioKpis] = useState(null);

  // --- User Settings (column visibility, widths, category order, density) ---
  const [userSettings, setUserSettings] = useState(getStoredUserSettings);
  const density = sanitizeDensity(userSettings?.density);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.density = density;
    }
  }, [density]);

  const setDensity = useCallback((nextMode) => {
    const clean = sanitizeDensity(nextMode);
    setUserSettings(prev => saveUserSettings({ ...prev, density: clean }));
  }, []);

  // --- Sync Engine State ---
  const [syncSettings, setSyncSettings] = useState(null);
  const [ebaySyncing, setEbaySyncing] = useState(false);
  const [vscoutSyncing, setVscoutSyncing] = useState(false);
  const [attentionSummary, setAttentionSummary] = useState(null);
  const [completenessMap, setCompletenessMap] = useState({});
  const [completenessSummary, setCompletenessSummary] = useState(null);
  const completenessReqIdRef = useRef(0);
  const [photoSummary, setPhotoSummary] = useState(null);
  const [photoSummaryByItem, setPhotoSummaryByItem] = useState({});
  const photoReqIdRef = useRef(0);

  // Debounce search input (300ms)
  const debounceTimerRef = useRef(null);
  useEffect(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, [search]);

  // Listen for settings changes dispatched from SettingsView
  useEffect(() => {
    const handleSettingsUpdate = (e) => {
      if (e.detail) setUserSettings(e.detail);
    };
    window.addEventListener('outpost-settings-updated', handleSettingsUpdate);
    return () => window.removeEventListener('outpost-settings-updated', handleSettingsUpdate);
  }, []);

  // --- Derived platform options ---
  const platformOptions = useMemo(() => {
    const custom = Array.isArray(platforms) ? platforms.map(p => (typeof p === 'string' ? p : (p?.name || ''))).filter(Boolean) : [];
    const defaults = ['eBay', 'Pristine Auction', 'Mercari', 'Whatnot', 'Private Sale', 'Other'];
    return Array.from(new Set([...custom, ...defaults]));
  }, [platforms]);

  // --- Derived category options ---
  const categoryOptions = useMemo(() => {
    const configured = userSettings?.categoryOrder || DEFAULT_CATEGORIES;
    const itemCats = items.map(it => it.category).filter(Boolean);
    return Array.from(new Set([...configured, ...itemCats]));
  }, [userSettings?.categoryOrder, items]);

  // --- Computed item metrics & sorting ---
  //
  // T-10 item 5: `_computedFloor` is GONE. It came from feeEngine's second,
  // divergent break-even formula, so the grid could show a floor the server
  // never persisted - two contradictory floors for one item. The authoritative
  // floor is the server-computed `min_sell_price` (or the user's explicit
  // `floor_price`). The remaining fields are margin/profit previews, labelled
  // as such in the UI, and are not persisted.
  const enrichedItemsWithMetrics = useMemo(() => {
    return items.map(it => {
      const breakdown = computeFeeBreakdown(it);
      return {
        ...it,
        _computedMargin: breakdown.marginPct,
        _computedNetProfit: breakdown.netProfit,
        _computedMarginHealth: breakdown.marginHealth,
      };
    });
  }, [items]);

  // Client-side quick sort for instant visual responsiveness
  const sortedItems = useMemo(() => {
    if (!sortConfig.key) return enrichedItemsWithMetrics;

    const isAllStatusView = !statusFilter || statusFilter === 'All';
    const isDefaultSort = sortPreset === 'default' || (sortConfig.key === 'created_at' && sortConfig.direction === 'desc');

    return [...enrichedItemsWithMetrics].sort((a, b) => {
      // Primary sort by status hierarchy when viewing 'All' statuses in default view
      if (isAllStatusView && isDefaultSort) {
        const rankA = getStatusRank(a.status);
        const rankB = getStatusRank(b.status);
        if (rankA !== rankB) {
          return rankA - rankB;
        }
      } else if (sortConfig.key === 'status') {
        const rankA = getStatusRank(a.status);
        const rankB = getStatusRank(b.status);
        if (rankA !== rankB) {
          return sortConfig.direction === 'asc' ? rankA - rankB : rankB - rankA;
        }
      }

      let valA;
      let valB;

      if (sortConfig.key === 'margin') {
        valA = a._computedMargin;
        valB = b._computedMargin;
      } else if (sortConfig.key === 'net_profit') {
        valA = a._computedNetProfit;
        valB = b._computedNetProfit;
      } else {
        valA = a[sortConfig.key];
        valB = b[sortConfig.key];
      }

      if (valA == null) valA = '';
      if (valB == null) valB = '';

      if (typeof valA === 'number' && typeof valB === 'number') {
        if (valA !== valB) {
          return sortConfig.direction === 'asc' ? valA - valB : valB - valA;
        }
      } else {
        const strA = String(valA).toLowerCase();
        const strB = String(valB).toLowerCase();
        if (strA < strB) return sortConfig.direction === 'asc' ? -1 : 1;
        if (strA > strB) return sortConfig.direction === 'asc' ? 1 : -1;
      }

      // Secondary tie-breaker within same rank / equal values: created_at desc, then SKU
      if (sortConfig.key !== 'created_at') {
        const dateA = a.created_at || '';
        const dateB = b.created_at || '';
        if (dateA !== dateB) {
          return dateB.localeCompare(dateA);
        }
      }

      const skuA = String(a.sku || a.id || '');
      const skuB = String(b.sku || b.id || '');
      return skuA.localeCompare(skuB);
    });
  }, [enrichedItemsWithMetrics, sortConfig, sortPreset, statusFilter]);

  // --- Status counts ---
  const statusCounts = useMemo(() => {
    if (serverStatusCounts && Object.keys(serverStatusCounts).length > 0) {
      return serverStatusCounts;
    }
    const counts = {};
    items.forEach(it => {
      const s = it.status || 'Available';
      counts[s] = (counts[s] || 0) + 1;
    });
    return counts;
  }, [serverStatusCounts, items]);

  // --- Data Fetching ---
  const fetchRequestIdRef = useRef(0);
  const fetchItems = useCallback(async (page = 1) => {
    const reqId = ++fetchRequestIdRef.current;
    setLoading(true);
    setError('');
    try {
      const params = { page, limit: 50 };
      if (debouncedSearch) params.q = debouncedSearch;
      if (statusFilter) params.status = statusFilter;
      if (categoryFilter && categoryFilter !== 'All') params.category = categoryFilter;
      if (listingFormatFilter && listingFormatFilter !== 'All') params.listing_format = listingFormatFilter;
      if (listingStatusFilter && listingStatusFilter !== 'All') params.listing_status = listingStatusFilter;
      if (prepStatusFilter && prepStatusFilter !== 'All') params.prep_status = prepStatusFilter;
      if (sourceTypeFilter && sourceTypeFilter !== 'All') params.source_type = sourceTypeFilter;
      if (channelFilter && channelFilter !== 'All') params.channel = channelFilter;

      // Server sort mapping
      if (sortConfig.key) {
        params.sort_by = sortConfig.key;
        params.sort_dir = sortConfig.direction;
      }

      const data = await getEnrichedItems(params);
      if (reqId === fetchRequestIdRef.current) {
        setItems(data.items || []);
        setPagination(data.pagination || { total: 0, page: 1, pages: 1 });
        if (data.status_counts) {
          setServerStatusCounts(data.status_counts);
        }
        if (data.listed_counts) {
          setListedCounts(data.listed_counts);
        }
        if (data.kpis) {
          setPortfolioKpis(data.kpis);
        }
      }
    } catch (e) {
      if (reqId === fetchRequestIdRef.current) {
        setError(e.message);
      }
    } finally {
      if (reqId === fetchRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, [debouncedSearch, statusFilter, categoryFilter, listingFormatFilter, listingStatusFilter, prepStatusFilter, sourceTypeFilter, channelFilter, sortConfig]);

  const fetchPlatforms = useCallback(async () => {
    try {
      const d = await getPlatforms();
      setPlatforms(d.platforms || []);
    } catch (e) {
      console.warn('[InventoryContext] fetchPlatforms failed:', e);
    }
  }, []);

  const refreshAttentionSummary = useCallback(async () => {
    try {
      const res = await getAttention({ status: 'open' });
      if (res?.counts) {
        setAttentionSummary({
          counts: res.counts,
          oldest_critical: res.oldest_critical || null,
          latest_run: res.latest_run || null
        });
      }
      return res;
    } catch (e) {
      console.warn('[InventoryContext] refreshAttentionSummary failed:', e);
      return null;
    }
  }, []);

  const refreshCompleteness = useCallback(async () => {
    const reqId = ++completenessReqIdRef.current;
    try {
      const res = await getItemsCompleteness('Listed,Available');
      if (reqId !== completenessReqIdRef.current) return null;
      const map = {};
      for (const row of res?.items || []) {
        if (row?.item_id) map[row.item_id] = row;
      }
      setCompletenessMap(map);
      setCompletenessSummary(res?.summary || null);
      return res;
    } catch (e) {
      if (reqId === completenessReqIdRef.current) {
        console.warn('[InventoryContext] refreshCompleteness failed:', e);
      }
      return null;
    }
  }, []);

  const refreshPhotoSummary = useCallback(async () => {
    const reqId = ++photoReqIdRef.current;
    try {
      const res = await getPhotoVerificationSummary();
      if (reqId !== photoReqIdRef.current) return null;
      setPhotoSummary(res?.counts || null);
      setPhotoSummaryByItem(res?.by_item_id || {});
      return res;
    } catch (e) {
      if (reqId === photoReqIdRef.current) {
        console.warn('[InventoryContext] refreshPhotoSummary failed:', e);
      }
      return null;
    }
  }, []);

  // Initial data load
  useEffect(() => {
    let active = true;
    fetchPlatforms();
    refreshAttentionSummary();
    refreshCompleteness();
    refreshPhotoSummary();
    getSyncSettings()
      .then(d => {
        if (active) setSyncSettings(d.settings || d);
      })
      .catch(err => {
        console.warn('[InventoryContext] getSyncSettings failed:', err);
      });
    return () => {
      active = false;
    };
  }, [fetchPlatforms, refreshAttentionSummary, refreshCompleteness, refreshPhotoSummary]);

  useEffect(() => {
    fetchItems(1);
  }, [debouncedSearch, statusFilter, categoryFilter, listingFormatFilter, listingStatusFilter, prepStatusFilter, sourceTypeFilter, channelFilter, sortConfig.key, sortConfig.direction]);

  // --- Sync Engine Handlers ---
  const handleSyncEbay = useCallback(async (options = { manual: true }) => {
    if (ebaySyncing) return;
    setEbaySyncing(true);
    try {
      const isManual = options?.manual !== false;
      const res = await syncAllEbayItems({ manual: isManual });
      if (!res?.skipped) {
        const updated = await getSyncSettings();
        setSyncSettings(updated.settings || updated);
        fetchItems(1);
      }
      if (res && res.success === false) {
        throw new Error(res.error || 'Pull from eBay reported failure');
      }
      return res;
    } catch (e) {
      console.warn('[InventoryContext] eBay auto-sync error:', e);
      try {
        const updated = await getSyncSettings();
        setSyncSettings(updated.settings || updated);
      } catch (_) {}
      throw e;
    } finally {
      setEbaySyncing(false);
    }
  }, [ebaySyncing, fetchItems]);

  const handleSyncVScout = useCallback(async () => {
    if (vscoutSyncing) return;
    setVscoutSyncing(true);
    try {
      await getVineScoutCatalog();
      const updated = await getSyncSettings();
      setSyncSettings(updated.settings || updated);
    } catch (e) {
      console.warn('[InventoryContext] VScout auto-sync error:', e);
    } finally {
      setVscoutSyncing(false);
    }
  }, [vscoutSyncing]);

  // Keep stable refs to sync handlers so search/filter typing does not reset the auto-sync interval
  const handleSyncEbayRef = useRef(handleSyncEbay);
  handleSyncEbayRef.current = handleSyncEbay;

  const handleSyncVScoutRef = useRef(handleSyncVScout);
  handleSyncVScoutRef.current = handleSyncVScout;

  const syncSettingsRef = useRef(syncSettings);
  syncSettingsRef.current = syncSettings;

  // Auto-polling loop - runs app-wide while InventoryProvider is mounted
  // Skips redundant pulls when the Worker cron already completed a fresh sync.
  const syncIntervalRef = useRef([]);
  useEffect(() => {
    // Clear any previous intervals
    syncIntervalRef.current.forEach(clearInterval);
    syncIntervalRef.current = [];

    if (!syncSettings) return;

    if (syncSettings.ebay_auto_sync) {
      const intervalM = Math.max(5, Number(syncSettings.ebay_sync_interval_m || 30));
      const ms = intervalM * 60 * 1000;
      const graceMs = 2 * 60 * 1000;
      syncIntervalRef.current.push(setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const rawTs = String(syncSettingsRef.current?.last_ebay_sync_at || '').trim();
        if (rawTs) {
          const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(rawTs);
          const isoTs = hasTz ? rawTs.replace(' ', 'T') : `${rawTs.replace(' ', 'T')}Z`;
          const lastSyncMs = new Date(isoTs).getTime();
          if (!isNaN(lastSyncMs) && (Date.now() - lastSyncMs) < (ms - graceMs)) {
            getSyncSettings()
              .then(d => setSyncSettings(d.settings || d))
              .catch(() => {});
            return;
          }
        }
        handleSyncEbayRef.current({ manual: false }).catch(() => {});
      }, ms));
    }
    if (syncSettings.vscout_auto_sync) {
      const ms = (syncSettings.vscout_sync_interval_m || 60) * 60 * 1000;
      syncIntervalRef.current.push(setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        handleSyncVScoutRef.current();
      }, ms));
    }

    return () => {
      syncIntervalRef.current.forEach(clearInterval);
      syncIntervalRef.current = [];
    };
  }, [syncSettings?.ebay_auto_sync, syncSettings?.ebay_sync_interval_m,
      syncSettings?.vscout_auto_sync, syncSettings?.vscout_sync_interval_m]);

  // --- Optimistic Local Updates ---
  const updateItemLocal = useCallback((id, patch) => {
    if (patch?.status) {
      setServerStatusCounts(prev => {
        const oldItem = items.find(it => it.id === id);
        if (!oldItem || oldItem.status === patch.status) return prev;
        const next = { ...prev };
        const oldStatus = oldItem.status || 'Available';
        const newStatus = patch.status;
        if (next[oldStatus] > 0) next[oldStatus] -= 1;
        next[newStatus] = (next[newStatus] || 0) + 1;
        return next;
      });
    }
    setItems(prev => prev.map(it => it.id === id ? { ...it, ...patch } : it));
  }, [items]);

  /**
   * Save a field update to the server and merge the response
   */
  const handleFieldSave = useCallback(async (id, patch) => {
    const res = await updateItem(id, patch);
    const merged = { ...patch, ...(res?.item || res || {}) };
    updateItemLocal(id, merged);
    return res;
  }, [updateItemLocal]);

  const refreshAll = useCallback(() => {
    fetchItems(pagination.page);
  }, [fetchItems, pagination.page]);

  // --- Sort handler from table column click ---
  const handleSort = useCallback((key) => {
    if (key === 'actions') return;
    setSortPreset('custom');
    setSortConfig(prev => {
      if (prev.key === key) {
        return { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' };
      }
      return { key, direction: 'asc' };
    });
  }, []);

  // --- Sort preset selector handler ---
  const applySortPreset = useCallback((preset) => {
    setSortPreset(preset);
    switch (preset) {
      case 'margin-desc':
        setSortConfig({ key: 'margin', direction: 'desc' });
        break;
      case 'margin-asc':
        setSortConfig({ key: 'margin', direction: 'asc' });
        break;
      case 'price-desc':
        setSortConfig({ key: 'current_list_price', direction: 'desc' });
        break;
      case 'price-asc':
        setSortConfig({ key: 'current_list_price', direction: 'asc' });
        break;
      case 'date-newest':
        setSortConfig({ key: 'created_at', direction: 'desc' });
        break;
      case 'date-oldest':
        setSortConfig({ key: 'created_at', direction: 'asc' });
        break;
      case 'default':
      default:
        setSortConfig({ key: 'created_at', direction: 'desc' });
        break;
    }
  }, []);

  const value = useMemo(() => ({
    // Data
    items,
    setItems,
    sortedItems,
    platforms,
    platformOptions,
    categoryOptions,
    pagination,
    statusCounts,
    listedCounts,
    // Filters
    search, setSearch,
    statusFilter, setStatusFilter,
    categoryFilter, setCategoryFilter,
    listingFormatFilter, setListingFormatFilter,
    listingStatusFilter, setListingStatusFilter,
    prepStatusFilter, setPrepStatusFilter,
    sourceTypeFilter, setSourceTypeFilter,
    dataHealthFilter, setDataHealthFilter,
    channelFilter, setChannelFilter,
    // Sorting
    sortConfig, handleSort,
    sortPreset, applySortPreset,
    // UI
    loading, error,
    pendingSaleItem, setPendingSaleItem,
    pendingCommandAction, setPendingCommandAction,
    portfolioKpis,
    // Settings
    userSettings, setUserSettings,
    density, setDensity,
    // Sync Engine
    syncSettings, setSyncSettings,
    ebaySyncing, vscoutSyncing,
    handleSyncEbay, handleSyncVScout,
    attentionSummary, refreshAttentionSummary,
    completenessMap, completenessSummary, refreshCompleteness,
    photoSummary, photoSummaryByItem, refreshPhotoSummary,
    // Actions
    fetchItems,
    fetchPlatforms,
    refreshAll,
    updateItemLocal,
    handleFieldSave,
  }), [
    items, sortedItems, platforms, platformOptions, categoryOptions,
    pagination, statusCounts, listedCounts,
    search, statusFilter, categoryFilter, listingFormatFilter, listingStatusFilter, prepStatusFilter, sourceTypeFilter, dataHealthFilter, channelFilter,
    sortConfig, sortPreset, applySortPreset,
    loading, error, pendingSaleItem, pendingCommandAction, portfolioKpis,
    userSettings,
    density, setDensity,
    syncSettings, ebaySyncing, vscoutSyncing, handleSyncEbay, handleSyncVScout,
    attentionSummary, refreshAttentionSummary,
    completenessMap, completenessSummary, refreshCompleteness,
    photoSummary, photoSummaryByItem, refreshPhotoSummary,
    fetchItems, fetchPlatforms, refreshAll, updateItemLocal, handleFieldSave, handleSort,
  ]);

  return (
    <InventoryContext.Provider value={value}>
      {children}
    </InventoryContext.Provider>
  );
}

export function useInventory() {
  const ctx = useContext(InventoryContext);
  if (!ctx) throw new Error('useInventory must be used within an InventoryProvider');
  return ctx;
}

