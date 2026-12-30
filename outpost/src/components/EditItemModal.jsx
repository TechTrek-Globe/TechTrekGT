import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { getItem, updateItem, saveComp, getComps, fetchLiveComps, getActiveEbayListings, fetchEbayItemAnalytics, fetchEbayItemDetail, getItemCompSnapshots, getItemPlatformListings, fetchEbayCategoryConditions, fetchEbayTaxonomyAspects, getEbayOAuthStatus } from '../utils/auctionApi';
import { normalizeAspectDefs, mergeAspectPrefill, dedupeAspectMapKeys } from '../utils/ebayAspectsForm';
import { resolveCategoryPathForId } from '../utils/ebayEnrichment';
import { CLIENT_SETTABLE_ATTR_SET } from '../../functions/utils/itemTypeSchema';
import { sanitizeListingHtml } from '../utils/listingCopyGenerator';
import { computeFeeBreakdown } from '../utils/feeEngine';
import { roundPrice, round2, formatCurrencyInput } from '../utils/formulaPreview';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  DEFAULT_EST_SHIPPING_COST,
  enforceMinShippingCost
} from '../../functions/utils/constants.js';
import { getItemFloorMetrics } from '../utils/pricingMetrics';
import { filterCompOutliers, evaluateApplyPriceGuard, formatAutoFetchCompsBanner } from '../../functions/utils/pricingComps.js';
import { cleanEbaySearchQuery, buildStructuredCompQuery } from '../utils/ebaySearch';
import { ALL_ITEM_CATEGORIES } from '../utils/itemCategories';
import {
  EMPTY_FORM,
  buildFormFromItem,
  buildItemPayloadFromForm,
  isItemFormDirty,
  applyHydrationToBaseline
} from '../utils/itemFormMapper';

// Subcomponents
import { EditModalHeader } from './edit/EditModalHeader';
import { EditModalSummaryBar } from './edit/EditModalSummaryBar';
import { EditModalFooter } from './edit/EditModalFooter';
import { EditTabNav } from './edit/EditTabNav';
import { EditTabFinancials } from './edit/EditTabFinancials';
import { EditTabDetails } from './edit/EditTabDetails';
import { EditTabReadiness } from './edit/EditTabReadiness';
import { EditTabComps } from './edit/EditTabComps';
import { EditTabPerformance } from './edit/EditTabPerformance';
import { EditTabVineScout } from './edit/EditTabVineScout';
import { EditTabHistory } from './edit/EditTabHistory';
import { AcquisitionCostCard } from './edit/AcquisitionCostCard';
import { EditTabListing } from './edit/EditTabListing';
import { SyncDiffModal } from './sync/SyncDiffModal';
import { ConfirmModal } from './ui/ConfirmModal';
import { resolvePlatformSaleDefaults } from '../utils/platformSaleDefaults';
import { resolveGuidedFixTarget } from '../utils/completenessFixMap';
import { isPartialItemStub } from '../utils/attentionHelpers';
import {
  DEFAULT_ITEM_MODAL_TAB,
  VINE_TOGGLE_GUIDE,
  resolveItemModalTab,
  resolveInitialItemModalNav,
  getLastVisitedModalTab,
  setLastVisitedModalTab,
  isTrackingOn,
  sanitizeFixGuideForSettings
} from '../utils/itemModalTabs';
import { selectItemReadiness } from '../utils/canonicalMetrics';
import { resolveItemType, ITEM_TYPE_PROFILES, ITEM_TYPES } from '../../functions/utils/itemTypeSchema.js';

const PLATFORM_FEE_PRESETS = {
  // T-10 item 3: the eBay preset uses the shared default rather than an inline
  // 13.5, so the preset, the seed row and every write path agree.
  'eBay':         { fee_pct: DEFAULT_PLATFORM_FEE_PCT * 100, flat_fee: DEFAULT_PLATFORM_FLAT_FEE },
  'Whatnot':      { fee_pct: 8.0,  flat_fee: 0.30 },
  'Mercari':      { fee_pct: 10.0, flat_fee: 0.50 },
  'Poshmark':     { fee_pct: 20.0, flat_fee: 0.00 },
  'SidelineSwap': { fee_pct: 12.0, flat_fee: 0.50 },
  'StockX':       { fee_pct: 10.0, flat_fee: 0.00 },
  'Private Sale': { fee_pct: 0.0,  flat_fee: 0.00 },
};

const STANDARD_CATEGORIES = ALL_ITEM_CATEGORIES;

export function EditItemModal({
  isOpen,
  item,
  categoryOptions = [],
  platformOptions = [],
  onClose,
  onUpdated,
  initialTab = null,
  initialFixGuide = null,
  highlightDeductionCodes = [],
  externalSyncVersion = 0,
  suppressEscape = false,
  syncSettings = null
}) {
  const trackShippingPackage = isTrackingOn(syncSettings, 'track_shipping_package');
  const trackStorageLocation = isTrackingOn(syncSettings, 'track_storage_location');

  const initialSeedForm = useMemo(() => (item ? buildFormFromItem(item) : EMPTY_FORM), [item?.id]);
  const initialIsSold = initialSeedForm.status === 'Sold' || item?.status === 'Sold';
  const initialIsVine = Boolean(initialSeedForm.is_vinescout);

  const computeInitialNavState = useCallback((reqTab, reqGuide, soldFlag, vineFlag) => {
    return resolveInitialItemModalNav({
      initialTab: reqTab,
      initialFixGuide: reqGuide,
      lastVisitedTab: getLastVisitedModalTab(),
      isSold: soldFlag,
      isVine: vineFlag,
      trackShippingPackage,
      trackStorageLocation
    });
  }, [trackShippingPackage, trackStorageLocation]);

  const initialNav = computeInitialNavState(initialTab, initialFixGuide, initialIsSold, initialIsVine);
  const [activeTab, setActiveTab] = useState(initialNav.tab);
  const [activeFixGuide, setActiveFixGuide] = useState(initialNav.guide);

  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const [form, setForm] = useState(initialSeedForm);
  const [initialForm, setInitialForm] = useState(initialSeedForm);
  const formRef = useRef(form);
  formRef.current = form;

  const handleApplyFieldsWithBaseline = useCallback((patch, opts = {}) => {
    if (!patch || typeof patch !== 'object') return;
    if (opts?.hydrateBaseline) {
      const currentForm = formRef.current;
      setForm(prev => ({ ...prev, ...patch }));
      setInitialForm(prevInit => applyHydrationToBaseline(currentForm, prevInit, patch));
      return;
    }
    setForm(prev => ({ ...prev, ...patch }));
  }, []);

  const isSold = form.status === 'Sold' || item?.status === 'Sold';
  const isVine = Boolean(form.is_vinescout);
  const isVineLocked = Boolean(
    item?.is_amazon ||
    (item?.invoice_ref && String(item.invoice_ref).startsWith('AMAZON-'))
  );

  const selectTab = useCallback((nextTab, opts = {}) => {
    const soldFlag = opts.isSold ?? isSold;
    const vineFlag = opts.isVine ?? isVine;
    const resolved = resolveItemModalTab(nextTab, { isSold: soldFlag, isVine: vineFlag });
    if (resolved.redirectedFromVine) {
      setActiveFixGuide(VINE_TOGGLE_GUIDE);
      setActiveTab('details');
      return;
    }
    setActiveTab(resolved.tab);
    setLastVisitedModalTab(resolved.tab);
  }, [isSold, isVine]);

  useEffect(() => {
    if (isOpen) {
      const nextForm = item ? buildFormFromItem(item) : EMPTY_FORM;
      const nextNav = computeInitialNavState(
        initialTab,
        initialFixGuide,
        nextForm.status === 'Sold' || item?.status === 'Sold',
        Boolean(nextForm.is_vinescout)
      );
      setActiveTab(nextNav.tab);
      setActiveFixGuide(nextNav.guide);
    }
  }, [isOpen, item?.id, initialTab, initialFixGuide, computeInitialNavState]);

  useEffect(() => {
    if (activeTab === 'vine' && !isVine) {
      setActiveTab('details');
    }
  }, [activeTab, isVine]);

  // Active eBay listings browser state
  const [ebayListings, setEbayListings] = useState([]);
  const [loadingEbayListings, setLoadingEbayListings] = useState(false);
  const [syncingEbay, setSyncingEbay] = useState(false);
  const [ebaySearch, setEbaySearch] = useState('');

  // Comps Draft state
  const [compsDraft, setCompsDraft] = useState({
    comp_1: '',
    comp_2: '',
    comp_3: '',
    active_comp_1: '',
    active_comp_2: '',
    active_comp_3: '',
    recommended_list_price: '',
    saving: false,
    applied: false,
    fetchingLive: false,
    fetchMsg: null,
  });

  // eBay Listing Performance Analytics state
  const [analytics, setAnalytics] = useState(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);
  const [analyticsError, setAnalyticsError] = useState('');
  const [analyticsRange, setAnalyticsRange] = useState(30);

  // Lifted comp snapshot + listing completeness state (shared by Readiness & Fixes + Pricing & Comps)
  const [snapshotData, setSnapshotData] = useState(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [photoSyncStatus, setPhotoSyncStatus] = useState(null);
  const snapReqIdRef = useRef(0);

  const loadSnapshotData = useCallback(async () => {
    if (!item?.id) return;
    const reqId = ++snapReqIdRef.current;
    setSnapshotLoading(true);
    setSnapshotError('');
    try {
      const res = await getItemCompSnapshots(item.id, 5);
      if (reqId === snapReqIdRef.current) setSnapshotData(res);
    } catch (e) {
      if (reqId === snapReqIdRef.current) setSnapshotError(e?.message || 'Failed to load comp snapshots.');
    } finally {
      if (reqId === snapReqIdRef.current) setSnapshotLoading(false);
    }
  }, [item?.id]);

  useEffect(() => {
    if (!isOpen || !item?.id) return;
    setSnapshotData(null);
    setSnapshotError('');
    setPhotoSyncStatus(null);
    loadSnapshotData();
  }, [isOpen, item?.id, loadSnapshotData]);

  useEffect(() => {
    if (!isOpen || !item?.id) return;
    const reqId = ++platformReqIdRef.current;
    setLoadingPlatformListings(true);
    getItemPlatformListings(item.id)
      .then(res => {
        if (reqId !== platformReqIdRef.current) return;
        setPlatformListings(Array.isArray(res?.listings) ? res.listings : []);
      })
      .catch(() => {
        if (reqId !== platformReqIdRef.current) return;
        setPlatformListings([]);
      })
      .finally(() => {
        if (reqId === platformReqIdRef.current) setLoadingPlatformListings(false);
      });
  }, [isOpen, item?.id]);

  // Lifted category metadata, taxonomy aspects, and capability flags (Phase 2.7)
  const [categoryConditions, setCategoryConditions] = useState(null);
  const [aspectDefs, setAspectDefs] = useState([]);
  const [aspectsLoading, setAspectsLoading] = useState(false);
  const [aspectsError, setAspectsError] = useState('');
  const [oauthCapabilities, setOauthCapabilities] = useState(null);
  const modalCondReqIdRef = useRef(0);
  const modalAspectsReqIdRef = useRef(0);
  const modalOauthReqIdRef = useRef(0);
  const modalCategoryId = String(form?.category_id || '').trim();

  useEffect(() => {
    if (!isOpen) return undefined;
    const reqId = ++modalOauthReqIdRef.current;
    getEbayOAuthStatus()
      .then(res => {
        if (reqId !== modalOauthReqIdRef.current) return;
        setOauthCapabilities(res?.capability_flags || null);
      })
      .catch(() => {
        if (reqId !== modalOauthReqIdRef.current) return;
        setOauthCapabilities(null);
      });
    return undefined;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || isSold || !/^\d{1,14}$/.test(modalCategoryId)) {
      setCategoryConditions(null);
      return undefined;
    }
    const reqId = ++modalCondReqIdRef.current;
    const timer = setTimeout(() => {
      fetchEbayCategoryConditions(modalCategoryId)
        .then(res => {
          if (reqId !== modalCondReqIdRef.current) return;
          setCategoryConditions(res && typeof res === 'object' ? res : null);
          const currentPath = String(formRef.current?.category_path || '').trim();
          const resolvedPath = resolveCategoryPathForId(modalCategoryId, { conditions: res });
          if (resolvedPath && (!currentPath || (!currentPath.includes(' > ') && resolvedPath.includes(' > ')))) {
            handleApplyFieldsWithBaseline({ category_path: resolvedPath }, { hydrateBaseline: true });
          }
        })
        .catch(() => {
          if (reqId !== modalCondReqIdRef.current) return;
          setCategoryConditions(null);
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [isOpen, isSold, modalCategoryId, item?.id, handleApplyFieldsWithBaseline]);

  useEffect(() => {
    if (!isOpen || isSold || !/^\d{1,14}$/.test(modalCategoryId)) {
      setAspectDefs([]);
      setAspectsLoading(false);
      setAspectsError('');
      return undefined;
    }
    const reqId = ++modalAspectsReqIdRef.current;
    let cancelled = false;
    setAspectsLoading(true);
    setAspectsError('');
    fetchEbayTaxonomyAspects(modalCategoryId)
      .then(res => {
        if (cancelled || reqId !== modalAspectsReqIdRef.current) return;
        const defs = normalizeAspectDefs(res?.required, res?.recommended);
        setAspectDefs(defs);
        const requiredNames = defs.filter(d => d.required).map(d => d.name);
        const cur = formRef.current || {};
        const clearedKeys = new Set(
          Array.isArray(cur.ebay_aspects_cleared)
            ? cur.ebay_aspects_cleared.map(k => String(k || '').trim()).filter(Boolean)
            : []
        );
        const merged = mergeAspectPrefill(defs, {
          existing: dedupeAspectMapKeys(cur.ebay_aspects),
          specs: cur.specs || '',
          itemState: {
            athlete: cur.athlete_person || '',
            team_or_band: cur.team_or_band || '',
            sport_genre: cur.sport_genre || '',
            authenticator: cur.authenticator || '',
            cert_number: cur.cert_number || '',
            inscription: cur.inscription || '',
            size: cur.size || '',
            brand: cur.brand || '',
            color: cur.color || '',
            jersey_number: cur.jersey_number || '',
            card_set: cur.card_set || '',
            card_year: cur.card_year || '',
            card_number: cur.card_number || '',
            parallel_serial: cur.parallel_serial || '',
            specs: cur.specs || '',
            isCustomJersey: Boolean(cur.is_custom_jersey),
            isPickguardSignedGuitar: Boolean(cur.is_pickguard_guitar)
          },
          clearedKeys
        });
        handleApplyFieldsWithBaseline({
          ebay_aspects: merged,
          ebay_aspects_required: requiredNames
        }, { hydrateBaseline: true });
      })
      .catch(err => {
        if (cancelled || reqId !== modalAspectsReqIdRef.current) return;
        setAspectDefs([]);
        setAspectsError(err?.message || 'Failed to load item specifics for this category.');
      })
      .finally(() => {
        if (!cancelled && reqId === modalAspectsReqIdRef.current) setAspectsLoading(false);
      });
    return () => { cancelled = true; };
  }, [isOpen, isSold, modalCategoryId, item?.id, handleApplyFieldsWithBaseline]);

  // Guided fix scroll + focus handler
  const handleStartGuidedFix = useCallback((deduction) => {
    const rawTarget = resolveGuidedFixTarget(deduction);
    const sanitized = sanitizeFixGuideForSettings(rawTarget, { trackShippingPackage, trackStorageLocation });
    if (!sanitized) {
      setActiveFixGuide(null);
      setActiveTab('details');
      return;
    }
    setActiveFixGuide(sanitized);
    if (sanitized.tab) selectTab(sanitized.tab);
  }, [trackShippingPackage, trackStorageLocation, selectTab]);

  const handleJumpToChecklistField = useCallback((entry) => {
    if (!entry) return;
    const targetTab = entry.tab || 'listing';
    setActiveFixGuide({
      code: entry.id || 'category_checklist',
      tab: targetTab,
      anchorId: entry.anchorId || 'fix-anchor-ebay-specifics',
      focusInputId: entry.focusInputId || '',
      title: entry.label || 'Update item detail',
      instructions: entry.detail || 'Update this field and click Save to Outpost when ready.',
      actionType: 'focus_input'
    });
    selectTab(targetTab);
  }, [selectTab]);

  const handleDismissFixGuide = useCallback(() => {
    setActiveFixGuide(null);
  }, []);

  const handleBackToReadiness = useCallback(() => {
    setActiveFixGuide(null);
    setActiveTab('readiness');
  }, []);

  useEffect(() => {
    if (!isOpen || !activeFixGuide) return;
    const anchorId = activeFixGuide.anchorId || '';
    const rawAnchorId = activeFixGuide.rawAnchorId || '';
    const focusInputId = activeFixGuide.focusInputId || '';
    if (!anchorId && !rawAnchorId && !focusInputId) return;
    const expandAncestors = (node, root) => {
      let ancestor = node?.parentElement;
      while (ancestor && ancestor !== root) {
        if (ancestor.tagName === 'DETAILS' && !ancestor.open) {
          ancestor.open = true;
        }
        ancestor = ancestor.parentElement;
      }
    };
    const scrollToAnchor = () => {
      const container = typeof document !== 'undefined' ? document.getElementById('edit-item-form') : null;
      if (!container) return false;
      if (focusInputId && /^[a-z0-9-]+$/i.test(focusInputId)) {
        const directInput = container.querySelector(`#${focusInputId}`);
        if (directInput) {
          expandAncestors(directInput, container);
          if (typeof directInput.scrollIntoView === 'function') {
            directInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          if (typeof directInput.focus === 'function') {
            try { directInput.focus({ preventScroll: true }); } catch (_) {}
          }
          return true;
        }
      }
      const el = (anchorId ? container.querySelector(`[data-fix-anchor="${anchorId}"]`) : null)
        || (rawAnchorId && /^[a-z0-9-]+$/i.test(rawAnchorId) ? container.querySelector(`#${rawAnchorId}`) : null)
        || (anchorId && /^[a-z0-9-]+$/i.test(anchorId) ? container.querySelector(`#${anchorId}`) : null);
      if (!el) return false;
      expandAncestors(el, container);
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      const focusTarget = el.querySelector('[data-fix-focus="true"]');
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus({ preventScroll: true }); } catch (_) {}
      }
      return true;
    };
    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollToAnchor) : null;
    const timerId = setTimeout(scrollToAnchor, 60);
    return () => {
      if (rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      clearTimeout(timerId);
    };
  }, [isOpen, activeTab, activeFixGuide?.anchorId, activeFixGuide?.rawAnchorId, activeFixGuide?.focusInputId]);

  // Completed sale & reconciled fee ledger state
  const [saleData, setSaleData] = useState(null);
  const [reconData, setReconData] = useState(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [syncDiffOpen, setSyncDiffOpen] = useState(false);
  const [syncDiffDirection, setSyncDiffDirection] = useState('pull');
  const [syncDiffItem, setSyncDiffItem] = useState(null);
  const [pushDiffPatch, setPushDiffPatch] = useState(null);
  const [syncDiffInitialSection, setSyncDiffInitialSection] = useState(null);
  const pendingSyncSectionRef = useRef(null);
  const listingPushHandlerRef = useRef(null);
  const [listingFooterMeta, setListingFooterMeta] = useState({
    pushLabel: 'Push final to eBay',
    pushBusy: false,
    previewDisabled: false,
    pushDisabled: false
  });
  const [platformListings, setPlatformListings] = useState([]);
  const [loadingPlatformListings, setLoadingPlatformListings] = useState(false);
  const platformReqIdRef = useRef(0);
  const latestEbayHtmlRef = useRef('');
  const [saleConfirmState, setSaleConfirmState] = useState(null);

  // Auto-saving state for immediate seller assumption synchronization
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoSavedTime, setAutoSavedTime] = useState(null);
  // T-11 item 9: auto-save failures were swallowed by console.warn only, so a
  // rejected partial update was invisible. These are surfaced in the header.
  const [autoSaveError, setAutoSaveError] = useState('');
  const autoSaveTimerRef = useRef(null);
  const pendingAutoSaveRef = useRef(null);
  const autoSaveInFlightRef = useRef(null);

  const autoSaveField = useCallback(async (fieldName, value) => {
    if (!item?.id) return;
    const runPromise = (async () => {
      try {
        setAutoSaving(true);
        setAutoSaveError('');
        const rawParsedVal = value === '' ? 0 : parseFloat(value);
        const coercedVal = fieldName === 'est_shipping_cost'
          ? enforceMinShippingCost(rawParsedVal)
          : rawParsedVal;
        const payload = {
          [fieldName]: fieldName === 'target_margin_pct' ? (coercedVal / 100) : coercedVal
        };
        const res = await updateItem(item.id, payload);
        if (res?.item || res) {
          const merged = { ...item, ...payload, ...(res.item || res) };
          if (onUpdated) onUpdated(item.id, merged);
          setInitialForm(prev => ({
            ...prev,
            [fieldName]: fieldName === 'est_shipping_cost' ? coercedVal.toFixed(2) : value
          }));
          setAutoSavedTime(Date.now());
        }
      } catch (e) {
        const msg = e?.message || 'Auto-save failed';
        console.warn('[EditItemModal] Auto-save error:', e);
        setAutoSaveError(`Could not save ${fieldName.replace(/_/g, ' ')}: ${msg}`);
      } finally {
        setAutoSaving(false);
      }
    })();
    autoSaveInFlightRef.current = runPromise;
    try {
      await runPromise;
    } finally {
      if (autoSaveInFlightRef.current === runPromise) {
        autoSaveInFlightRef.current = null;
      }
    }
  }, [item, onUpdated]);

  const flushPendingAutoSave = useCallback(() => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    const pending = pendingAutoSaveRef.current;
    if (pending) {
      pendingAutoSaveRef.current = null;
      void autoSaveField(pending.fieldName, pending.value);
    }
  }, [autoSaveField]);

  const flushPendingAutoSaveAsync = useCallback(async () => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    const pending = pendingAutoSaveRef.current;
    if (pending) {
      pendingAutoSaveRef.current = null;
      await autoSaveField(pending.fieldName, pending.value);
    }
    if (autoSaveInFlightRef.current) {
      await autoSaveInFlightRef.current;
    }
  }, [autoSaveField]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushPendingAutoSave();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('beforeunload', flushPendingAutoSave);
    return () => {
      flushPendingAutoSave();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', flushPendingAutoSave);
    };
  }, [flushPendingAutoSave]);

  const updateField = (key, value, immediate = false) => {
    setForm(prev => ({ ...prev, [key]: value }));

    // Real-time auto-persistence for seller assumptions (est_shipping_cost, target_margin_pct).
    // The payload carries ONLY the edited field, so the server must leave every
    // other column untouched; that is enforced in functions/api/items/[id].js.
    if (key === 'est_shipping_cost' || key === 'target_margin_pct') {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      if (immediate) {
        pendingAutoSaveRef.current = null;
        autoSaveField(key, value);
      } else {
        pendingAutoSaveRef.current = { fieldName: key, value };
        autoSaveTimerRef.current = setTimeout(() => {
          pendingAutoSaveRef.current = null;
          autoSaveField(key, value);
        }, 500);
      }
    }
  };

  const fmtCompVal = (val) => formatCurrencyInput(val);

  const lastItemIdRef = useRef(null);
  const lastItemWasStubRef = useRef(false);
  const fetchedCompItemIdRef = useRef(null);
  const itemIsStub = isPartialItemStub(item);

  // Reset tracking when modal closes
  useEffect(() => {
    if (!isOpen) {
      lastItemIdRef.current = null;
      lastItemWasStubRef.current = false;
      fetchedCompItemIdRef.current = null;
    }
  }, [isOpen]);

  // Populate form when modal opens for a new item or transitions from a stub to a hydrated record
  useEffect(() => {
    if (!isOpen || !item) return;

    const isNewItem = item.id !== lastItemIdRef.current;
    const becameHydrated = item.id === lastItemIdRef.current && lastItemWasStubRef.current && !itemIsStub;

    if (isNewItem || becameHydrated) {
      lastItemIdRef.current = item.id;
      lastItemWasStubRef.current = itemIsStub;

      const populated = buildFormFromItem(item);

      setForm(populated);
      setInitialForm(populated);

      // Comps
      setCompsDraft({
        comp_1: fmtCompVal(item.comp_1),
        comp_2: fmtCompVal(item.comp_2),
        comp_3: fmtCompVal(item.comp_3),
        active_comp_1: fmtCompVal(item.active_comp_1),
        active_comp_2: fmtCompVal(item.active_comp_2),
        active_comp_3: fmtCompVal(item.active_comp_3),
        recommended_list_price: fmtCompVal(item.recommended_list_price || item.current_list_price || item.suggested_list_price),
        saving: false,
        applied: false,
        fetchingLive: false,
        fetchMsg: null,
      });

      // Reset Analytics on item change
      analyticsAttemptedRef.current = {};
      analyticsFetchRequestIdRef.current = 0;
      setAnalytics(null);
      setLoadingAnalytics(false);
      setAnalyticsError('');
      setAnalyticsRange(30);
      const nextNav = computeInitialNavState(
        initialTab,
        initialFixGuide,
        populated.status === 'Sold' || item?.status === 'Sold',
        Boolean(populated.is_vinescout)
      );
      setActiveTab(nextNav.tab);
      setActiveFixGuide(nextNav.guide);

      // Start search empty so all active store listings are visible immediately
      setEbaySearch('');
      if (!itemIsStub && item.status !== 'Sold' && item.status !== 'Returned / Refunded') {
        fetchActiveListings();
      }

      // Initialize sale & reconciliation data from item props or fetch fresh
      const initialSale = item.sale || (item.sale_id ? {
        id: item.sale_id,
        gross_sale_price: item.gross_sale_price,
        buyer_shipping_paid: item.buyer_shipping_paid,
        actual_shipping_cost: item.actual_shipping_cost,
        platform_fees_amt: item.platform_fees_amt,
        promoted_listing_fee: item.promoted_listing_fee,
        net_proceeds: item.net_proceeds,
        net_profit: item.net_profit,
        buyer_handle: item.buyer_handle,
        ebay_order_id: item.ebay_order_id,
        fee_reconciled: item.fee_reconciled
      } : null);

      const initialRecon = item.reconciliation || (item.recon_final_value_fee != null ? {
        final_value_fee: item.recon_final_value_fee,
        promoted_listing_fee: item.recon_promoted_listing_fee,
        shipping_label_cost: item.recon_shipping_label_cost
      } : null);

      setSaleData(initialSale);
      setReconData(initialRecon);

      if (item.status === 'Sold' || item.sale_id || populated.status === 'Sold') {
        const reqItemId = item.id;
        getItem(reqItemId).then(res => {
          if (lastItemIdRef.current === reqItemId) {
            if (res?.sale) setSaleData(res.sale);
            if (res?.reconciliation) setReconData(res.reconciliation);
          }
        }).catch(err => {
          console.warn('[EditItemModal] Failed to fetch sale details:', err);
        });
      }

      setError('');
      setSuccess('');
      setSaveSuccess(false);
    }
  }, [isOpen, item?.id, itemIsStub, initialTab]);

  // Synchronize comps directly from database once per opened item
  useEffect(() => {
    if (!isOpen || !item?.id) return;
    if (fetchedCompItemIdRef.current === item.id) return;
    fetchedCompItemIdRef.current = item.id;

    let cancelled = false;

    getComps({ item_id: item.id })
      .then((data) => {
        if (cancelled) return;
        const comp = data?.comps?.[0] || data?.comp;
        if (comp) {
          const fresh1 = fmtCompVal(comp.comp_1);
          const fresh2 = fmtCompVal(comp.comp_2);
          const fresh3 = fmtCompVal(comp.comp_3);
          const freshActive1 = fmtCompVal(comp.active_comp_1);
          const freshActive2 = fmtCompVal(comp.active_comp_2);
          const freshActive3 = fmtCompVal(comp.active_comp_3);
          const freshRec = fmtCompVal(comp.recommended_list_price);

          setCompsDraft(prev => ({
            ...prev,
            comp_1: fresh1 || prev.comp_1,
            comp_2: fresh2 || prev.comp_2,
            comp_3: fresh3 || prev.comp_3,
            active_comp_1: freshActive1 || prev.active_comp_1,
            active_comp_2: freshActive2 || prev.active_comp_2,
            active_comp_3: freshActive3 || prev.active_comp_3,
            recommended_list_price: freshRec || prev.recommended_list_price
          }));
        }
      })
      .catch((err) => {
        console.warn('[EditItemModal] Background comps load note:', err?.message || err);
      });

    return () => { cancelled = true; };
  }, [isOpen, item?.id]);

  const lastExternalSyncRef = useRef(externalSyncVersion);
  useEffect(() => {
    if (!isOpen || !item) return;
    if (externalSyncVersion !== lastExternalSyncRef.current) {
      lastExternalSyncRef.current = externalSyncVersion;
      if (item.id === lastItemIdRef.current) {
        const synced = buildFormFromItem(item);
        setForm(synced);
        setInitialForm(synced);
      }
    }
  }, [externalSyncVersion, isOpen, item]);

  // Dirty state calculation (shallow field comparison normalizing null/undefined/'')
  const isDirty = useMemo(() => {
    return isItemFormDirty(form, initialForm);
  }, [form, initialForm]);

  const buildMergedItemWritePayload = useCallback((baseForm) => {
    const rawPayload = buildItemPayloadFromForm(baseForm);
    let existingAttrs = {};
    if (item?.attributes) {
      try {
        existingAttrs = typeof item.attributes === 'string'
          ? JSON.parse(item.attributes)
          : (item.attributes || {});
      } catch (_) {}
    }
    const sanitizedEbayHtml = latestEbayHtmlRef.current
      ? sanitizeListingHtml(latestEbayHtmlRef.current)
      : (baseForm?.ebay_description ? sanitizeListingHtml(baseForm.ebay_description) : '');
    const mergedAttrs = {
      ...existingAttrs,
      brand: rawPayload.brand,
      team_or_band: rawPayload.team_or_band,
      inscription: rawPayload.inscription,
      size: rawPayload.size,
      is_wearable: rawPayload.is_wearable,
      is_custom_jersey: rawPayload.is_custom_jersey,
      is_pickguard_guitar: rawPayload.is_pickguard_guitar,
      target_net: rawPayload.target_net,
      condition_header: rawPayload.condition_header,
      condition_subheader: rawPayload.condition_subheader,
      features: rawPayload.features,
      specs: rawPayload.specs,
      compatibility: rawPayload.compatibility,
      included_in_sale: rawPayload.included_in_sale,
      ebay_title: rawPayload.ebay_title ?? null,
      ebay_subtitle: rawPayload.ebay_subtitle ?? null,
      ...(sanitizedEbayHtml ? { ebay_description: sanitizedEbayHtml } : {}),
      ai_middle_section: rawPayload.ai_middle_section ?? null,
      category_id: rawPayload.category_id ?? null,
      category_path: rawPayload.category_path ?? null,
      ...(rawPayload.ebay_aspects !== undefined ? { ebay_aspects: rawPayload.ebay_aspects } : {}),
      ...(rawPayload.ebay_aspects_required !== undefined ? { ebay_aspects_required: rawPayload.ebay_aspects_required } : {}),
      ebay_aspects_cleared: rawPayload.ebay_aspects_cleared ?? null,
      ...(rawPayload.condition_descriptors !== undefined ? { condition_descriptors: rawPayload.condition_descriptors } : {}),
      ...(rawPayload.condition_descriptor_required_ids !== undefined ? { condition_descriptor_required_ids: rawPayload.condition_descriptor_required_ids } : {}),
      shipping_policy: rawPayload.shipping_policy ?? null,
      return_policy: rawPayload.return_policy ?? null,
      channel_meta: rawPayload.channel_meta ?? null
    };
    const settableAttributes = {};
    for (const [k, v] of Object.entries(mergedAttrs)) {
      if (CLIENT_SETTABLE_ATTR_SET.has(k)) settableAttributes[k] = v;
    }
    return {
      ...rawPayload,
      ...(sanitizedEbayHtml ? { ebay_description: sanitizedEbayHtml } : {}),
      attributes: settableAttributes
    };
  }, [item?.attributes]);

  // Handle escape key
  const handleClose = useCallback(() => {
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && isOpen && !suppressEscape) {
        handleClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, suppressEscape, handleClose]);

  const fetchActiveListings = async () => {
    setLoadingEbayListings(true);
    try {
      const data = await getActiveEbayListings({ limit: 200 });
      setEbayListings(data.listings || []);
    } catch (err) {
      console.error('[EditItemModal] Failed to fetch active eBay listings:', err);
      setEbayListings([]);
    } finally {
      setLoadingEbayListings(false);
    }
  };

  const handlePlatformChange = (p) => {
    const resolved = resolvePlatformSaleDefaults(p, [], item);
    setForm(prev => ({
      ...prev,
      platform: p,
      platform_fee_pct: resolved.platformFeePct,
      platform_flat_fee: resolved.platformFlatFee,
      ...(resolved.isLocal ? {
        buyer_shipping_cost: '0.00',
        ebay_promoted_rate: ''
      } : {})
    }));
  };

  const handleSyncWithEbay = async (targetListingId = null) => {
    const listingIdToSync = targetListingId || form.ebay_listing_id;
    if (!listingIdToSync || !item?.id) return;
    await flushPendingAutoSaveAsync();
    // Open side-by-side Pull from eBay diff preview before writing anything
    setSyncDiffItem(item);
    setSyncDiffDirection('pull');
    setSyncDiffOpen(true);
  };

  const handleOpenPushPreview = useCallback(async (customPatch = null) => {
    if (!item?.id || !form.ebay_listing_id || form.status === 'Sold') return;
    await flushPendingAutoSaveAsync();
    let targetItem = item;
    if (isDirty) {
      setSaving(true);
      setError('');
      try {
        const payload = buildMergedItemWritePayload(form);
        const res = await updateItem(item.id, payload);
        const merged = {
          ...item,
          ...payload,
          ...(res?.item || res || {})
        };
        targetItem = merged;
        if (onUpdated) onUpdated(item.id, merged);
        setInitialForm(form);
      } catch (err) {
        setError(err?.message || 'Failed to save changes before opening Push preview.');
        return;
      } finally {
        setSaving(false);
      }
    }
    const targetSection = pendingSyncSectionRef.current;
    pendingSyncSectionRef.current = null;
    setPushDiffPatch(customPatch && typeof customPatch === 'object' ? customPatch : null);
    setSyncDiffInitialSection(targetSection || null);
    setSyncDiffItem(targetItem);
    setSyncDiffDirection('push');
    setSyncDiffOpen(true);
  }, [item, form, isDirty, flushPendingAutoSaveAsync, buildMergedItemWritePayload, onUpdated]);

  const handleOpenPushPreviewForSection = useCallback((customPatch = null, initialSection = null) => {
    pendingSyncSectionRef.current = initialSection || null;
    return handleOpenPushPreview(customPatch);
  }, [handleOpenPushPreview]);

  const handleRegisterListingFooter = useCallback((meta) => {
    if (!meta || typeof meta !== 'object') return;
    if (typeof meta.onPush === 'function') {
      listingPushHandlerRef.current = meta.onPush;
    }
    setListingFooterMeta(prev => {
      const next = {
        pushLabel: meta.pushLabel || 'Push final to eBay',
        pushBusy: Boolean(meta.pushBusy),
        previewDisabled: Boolean(meta.previewDisabled),
        pushDisabled: Boolean(meta.pushDisabled)
      };
      if (
        prev.pushLabel === next.pushLabel &&
        prev.pushBusy === next.pushBusy &&
        prev.previewDisabled === next.previewDisabled &&
        prev.pushDisabled === next.pushDisabled
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const handlePairEbayListing = async (listingOrId) => {
    let id = '';
    let price = null;
    let sku = null;
    let rate = null;
    let shipCost = null;

    if (typeof listingOrId === 'object' && listingOrId !== null) {
      id = String(listingOrId.listing_id || '').trim();
      price = listingOrId.price;
      sku = listingOrId.sku;
      rate = listingOrId.promoted_rate;
      shipCost = listingOrId.buyer_shipping_cost;
    } else {
      id = String(listingOrId || '').trim();
    }

    if (!id) return;

    setForm(prev => ({
      ...prev,
      ebay_listing_id: id,
      platform: 'eBay',
      status: prev.status === 'Draft' || prev.status === 'Available' ? 'Listed' : prev.status,
      date_listed: prev.date_listed || new Date().toISOString().split('T')[0],
      current_list_price: price != null && !prev.current_list_price ? Number(price).toFixed(2) : prev.current_list_price,
      sku: sku && !prev.sku ? sku : prev.sku,
      ebay_promoted_rate: rate != null && rate > 0 ? String(rate) : prev.ebay_promoted_rate,
      buyer_shipping_cost: shipCost != null ? String(Number(shipCost).toFixed(2)) : prev.buyer_shipping_cost
    }));

    await handleSyncWithEbay(id, rate);
  };

  // Comps calculations & actions
  const updateCompDraft = (field, value) => {
    setCompsDraft(prev => {
      const updated = { ...prev, [field]: value, applied: false };
      const c1 = field === 'comp_1' ? value : updated.comp_1;
      const c2 = field === 'comp_2' ? value : updated.comp_2;
      const c3 = field === 'comp_3' ? value : updated.comp_3;
      const a1 = field === 'active_comp_1' ? value : updated.active_comp_1;
      const a2 = field === 'active_comp_2' ? value : updated.active_comp_2;
      const a3 = field === 'active_comp_3' ? value : updated.active_comp_3;

      const soldVals = [c1, c2, c3].filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0).map(Number);
      const activeVals = [a1, a2, a3].filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0).map(Number);

      const soldAvg = filterCompOutliers(soldVals).avg;
      const activeAvg = filterCompOutliers(activeVals).avg;

      if (field.startsWith('comp_') || field.startsWith('active_comp_')) {
        const target = soldAvg || activeAvg;
        if (target != null) {
          updated.recommended_list_price = Number(target).toFixed(2);
        }
      }
      return updated;
    });
  };

  const handleLookupEbayItem = async (idOrUrl, targetSlot = 'comp_1') => {
    if (!idOrUrl || !idOrUrl.trim()) return;
    try {
      const detail = await fetchEbayItemDetail(idOrUrl);
      if (detail && detail.price != null) {
        const itemObj = {
          title: detail.title || 'eBay Listing',
          price: detail.price,
          image_url: detail.image_url || null,
          item_url: detail.item_url || (detail.itemId ? `https://www.ebay.com/itm/${detail.itemId}` : null),
          ebay_item_id: detail.itemId || null,
          condition: detail.condition || 'Sold / Ended'
        };
        const itemKey = `${targetSlot}_item`;
        setCompsDraft(prev => {
          const updated = {
            ...prev,
            [targetSlot]: Number(detail.price).toFixed(2),
            [itemKey]: itemObj,
            applied: false
          };
          const c1 = targetSlot === 'comp_1' ? detail.price : updated.comp_1;
          const c2 = targetSlot === 'comp_2' ? detail.price : updated.comp_2;
          const c3 = targetSlot === 'comp_3' ? detail.price : updated.comp_3;
          const a1 = targetSlot === 'active_comp_1' ? detail.price : updated.active_comp_1;
          const a2 = targetSlot === 'active_comp_2' ? detail.price : updated.active_comp_2;
          const a3 = targetSlot === 'active_comp_3' ? detail.price : updated.active_comp_3;
          const soldVals = [c1, c2, c3].filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0).map(Number);
          const activeVals = [a1, a2, a3].filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0).map(Number);
          const target = filterCompOutliers(soldVals).avg || filterCompOutliers(activeVals).avg || null;
          if (target != null) {
            updated.recommended_list_price = Number(target).toFixed(2);
          }
          return updated;
        });
        return { success: true, detail: itemObj };
      } else {
        throw new Error('Listing found, but no sale/list price was returned.');
      }
    } catch (err) {
      throw new Error(err.message || 'Failed to lookup eBay listing.');
    }
  };

  const handleSaveComps = async (applyToItem = false) => {
    setCompsDraft(prev => ({ ...prev, saving: true }));
    setError('');
    setSuccess('');
    try {
      const c1 = (compsDraft.comp_1 !== '' && compsDraft.comp_1 != null && !isNaN(Number(compsDraft.comp_1)) && Number(compsDraft.comp_1) > 0) ? Number(compsDraft.comp_1) : null;
      const c2 = (compsDraft.comp_2 !== '' && compsDraft.comp_2 != null && !isNaN(Number(compsDraft.comp_2)) && Number(compsDraft.comp_2) > 0) ? Number(compsDraft.comp_2) : null;
      const c3 = (compsDraft.comp_3 !== '' && compsDraft.comp_3 != null && !isNaN(Number(compsDraft.comp_3)) && Number(compsDraft.comp_3) > 0) ? Number(compsDraft.comp_3) : null;
      const a1 = (compsDraft.active_comp_1 !== '' && compsDraft.active_comp_1 != null && !isNaN(Number(compsDraft.active_comp_1)) && Number(compsDraft.active_comp_1) > 0) ? Number(compsDraft.active_comp_1) : null;
      const a2 = (compsDraft.active_comp_2 !== '' && compsDraft.active_comp_2 != null && !isNaN(Number(compsDraft.active_comp_2)) && Number(compsDraft.active_comp_2) > 0) ? Number(compsDraft.active_comp_2) : null;
      const a3 = (compsDraft.active_comp_3 !== '' && compsDraft.active_comp_3 != null && !isNaN(Number(compsDraft.active_comp_3)) && Number(compsDraft.active_comp_3) > 0) ? Number(compsDraft.active_comp_3) : null;
      const rec = (compsDraft.recommended_list_price !== '' && compsDraft.recommended_list_price != null && !isNaN(Number(compsDraft.recommended_list_price)) && Number(compsDraft.recommended_list_price) > 0) ? Number(compsDraft.recommended_list_price) : null;

      if (applyToItem) {
        const soldVals = [c1, c2, c3].filter(v => v != null && v > 0);
        const soldFiltered = filterCompOutliers(soldVals, { anchorPrice: item?.current_list_price, dedupe: true });
        const guard = evaluateApplyPriceGuard({
          targetPrice: rec,
          item: { ...item, ...form },
          minSellPrice: item?.min_sell_price,
          soldAvg: soldFiltered.avg,
          median: soldFiltered.median
        });
        if (guard.blocked) {
          setError(guard.warningMessage || 'Price blocked by floor, margin, or outlier guard.');
          setCompsDraft(prev => ({ ...prev, saving: false }));
          return;
        }
      }

      await saveComp({
        item_id: item.id,
        comp_1: c1,
        comp_2: c2,
        comp_3: c3,
        active_comp_1: a1,
        active_comp_2: a2,
        active_comp_3: a3,
        recommended_list_price: rec,
        apply_to_item: applyToItem
      });
      setCompsDraft(prev => ({ ...prev, saving: false, applied: applyToItem }));
      setSuccess(applyToItem ? 'Target price applied to item listing!' : 'Market comps saved successfully!');

      const compsPatch = {
        comp_1: c1,
        comp_2: c2,
        comp_3: c3,
        active_comp_1: a1,
        active_comp_2: a2,
        active_comp_3: a3,
        recommended_list_price: rec
      };

      if (applyToItem && rec) {
        const roundedRec = round2(rec);
        setForm(prev => ({ ...prev, current_list_price: formatCurrencyInput(roundedRec) }));
        compsPatch.current_list_price = roundedRec;
      }

      if (onUpdated) {
        onUpdated(item.id, compsPatch);
      }
    } catch (err) {
      setError(`Save comps failed: ${err.message}`);
      setCompsDraft(prev => ({ ...prev, saving: false }));
    }
  };

  const analyticsAttemptedRef = useRef({});
  const analyticsFetchRequestIdRef = useRef(0);

  // eBay Listing Performance Analytics fetch handler (AUDIT-004 monotonic request tracking)
  const handleFetchAnalytics = useCallback(async (range = 30, force = false) => {
    if (!item?.id || !form.ebay_listing_id) return;
    const fetchKey = `${item.id}_${form.ebay_listing_id}_${range}`;
    analyticsAttemptedRef.current[fetchKey] = true;
    const requestId = ++analyticsFetchRequestIdRef.current;
    setLoadingAnalytics(true);
    setAnalyticsError('');
    try {
      const data = await fetchEbayItemAnalytics(item.id, range, force);
      if (requestId !== analyticsFetchRequestIdRef.current) return;
      if (data?.needsReauth) {
        setAnalytics(data);
        setAnalyticsError(data.error || 'eBay Analytics scope approval required.');
      } else {
        setAnalytics(data);
      }
    } catch (e) {
      if (requestId !== analyticsFetchRequestIdRef.current) return;
      setAnalyticsError(e.message || 'Failed to fetch listing performance data');
    } finally {
      if (requestId === analyticsFetchRequestIdRef.current) {
        setLoadingAnalytics(false);
      }
    }
  }, [item?.id, form.ebay_listing_id]);

  // Auto-fetch analytics when navigating to the Activity tab
  useEffect(() => {
    if (activeTab !== 'activity' || !form.ebay_listing_id || !item?.id) return;
    const fetchKey = `${item.id}_${form.ebay_listing_id}_${analyticsRange}`;
    if (!analytics && !loadingAnalytics && !analyticsError && !analyticsAttemptedRef.current[fetchKey]) {
      handleFetchAnalytics(analyticsRange, false);
    }
  }, [activeTab, analytics, loadingAnalytics, analyticsError, form.ebay_listing_id, analyticsRange, handleFetchAnalytics, item?.id]);


  const handleFetchLiveComps = async (customQuery = null) => {
    setCompsDraft(prev => ({ ...prev, fetchingLive: true, fetchMsg: null }));
    try {
      const q = (customQuery && customQuery.trim()) || buildStructuredCompQuery({
        ...item,
        item_name: form.item_name || item.item_name,
        athlete_person: form.athlete_person || item.athlete_person,
        category: form.category || item.category,
        item_subtype: form.item_subtype || item.item_subtype,
        authenticator: form.authenticator || item.authenticator,
        inscription: form.inscription || item.inscription,
        framing_status: form.framing_status || item.framing_status,
        dimensions: form.dimensions || item.dimensions,
        card_year: form.card_year || item.card_year,
        card_set: form.card_set || item.card_set,
        card_grade: form.card_grade || item.card_grade
      });
      const res = await fetchLiveComps(q, item.id);
      if (res && res.success && res.count > 0) {
        setCompsDraft(prev => ({
          ...prev,
          comp_1: res.comp_1 != null ? formatCurrencyInput(res.comp_1) : prev.comp_1,
          comp_2: res.comp_2 != null ? formatCurrencyInput(res.comp_2) : prev.comp_2,
          comp_3: res.comp_3 != null ? formatCurrencyInput(res.comp_3) : prev.comp_3,
          comp_1_item: res.comp_1_item || null,
          comp_2_item: res.comp_2_item || null,
          comp_3_item: res.comp_3_item || null,
          active_comp_1: res.active_comp_1 != null ? formatCurrencyInput(res.active_comp_1) : prev.active_comp_1,
          active_comp_2: res.active_comp_2 != null ? formatCurrencyInput(res.active_comp_2) : prev.active_comp_2,
          active_comp_3: res.active_comp_3 != null ? formatCurrencyInput(res.active_comp_3) : prev.active_comp_3,
          active_comp_1_item: res.active_comp_1_item || null,
          active_comp_2_item: res.active_comp_2_item || null,
          active_comp_3_item: res.active_comp_3_item || null,
          sold_comps: res.sold_comps || [],
          active_comps: res.active_comps || [],
          query_used: res.query || q,
          recommended_list_price: formatCurrencyInput(res.recommended_list_price || res.live_avg || res.median || prev.recommended_list_price),
          fetchingLive: false,
          fetchMsg: {
            type: 'success',
            text: formatAutoFetchCompsBanner(res)
          },
          applied: false,
        }));
      } else {
        setCompsDraft(prev => ({
          ...prev,
          fetchingLive: false,
          fetchMsg: { type: 'info', text: 'No live comps found on eBay. Click the eBay link to test your search.' }
        }));
      }
    } catch (err) {
      setCompsDraft(prev => ({
        ...prev,
        fetchingLive: false,
        fetchMsg: { type: 'error', text: err.message || 'Error fetching live eBay comps.' }
      }));
    }
  };

  // Single canonical pricing, landed cost, and break-even floor computation
  const livePricing = useMemo(() => {
    return getItemFloorMetrics({
      ...item,
      ...form,
      current_list_price: form.current_list_price !== '' ? form.current_list_price : null,
      buyer_shipping_cost: parseFloat(form.buyer_shipping_cost) || 0,
      true_total_cost: form.true_total_cost !== '' ? form.true_total_cost : (item?.true_total_cost ?? 0),
      unit_price: form.unit_price !== '' ? form.unit_price : (item?.unit_price ?? 0),
      floor_price: form.floor_price !== '' ? form.floor_price : null,
      platform_fee_pct: (parseFloat(form.platform_fee_pct) || DEFAULT_PLATFORM_FEE_PCT * 100) / 100,
      platform_flat_fee: parseFloat(form.platform_flat_fee) || DEFAULT_PLATFORM_FLAT_FEE,
      ebay_promoted_rate: parseFloat(form.ebay_promoted_rate) || 0,
      est_shipping_cost: enforceMinShippingCost(form.est_shipping_cost),
      target_margin_pct: (parseFloat(form.target_margin_pct) || DEFAULT_TARGET_MARGIN_PCT * 100) / 100
    });
  }, [
    item,
    form.current_list_price,
    form.buyer_shipping_cost,
    form.true_total_cost,
    form.unit_price,
    form.floor_price,
    form.platform_fee_pct,
    form.platform_flat_fee,
    form.ebay_promoted_rate,
    form.est_shipping_cost,
    form.target_margin_pct
  ]);
  const liveFees = livePricing.breakdown;

  // Execute item save (after Sold/leave-Sold confirmation when applicable)
  const commitSavePayload = async (payload) => {
    setSaving(true);
    setError('');
    setSuccess('');

    try {
      // Auto-save comps if any comp value exists in draft
      const hasCompsData = [
        compsDraft.comp_1, compsDraft.comp_2, compsDraft.comp_3,
        compsDraft.active_comp_1, compsDraft.active_comp_2, compsDraft.active_comp_3,
        compsDraft.recommended_list_price
      ].some(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0);

      let savedComps = null;
      if (hasCompsData) {
        try {
          const compPayload = {
            item_id: item.id,
            comp_1: (compsDraft.comp_1 !== '' && compsDraft.comp_1 != null && !isNaN(Number(compsDraft.comp_1)) && Number(compsDraft.comp_1) > 0) ? round2(compsDraft.comp_1) : null,
            comp_2: (compsDraft.comp_2 !== '' && compsDraft.comp_2 != null && !isNaN(Number(compsDraft.comp_2)) && Number(compsDraft.comp_2) > 0) ? round2(compsDraft.comp_2) : null,
            comp_3: (compsDraft.comp_3 !== '' && compsDraft.comp_3 != null && !isNaN(Number(compsDraft.comp_3)) && Number(compsDraft.comp_3) > 0) ? round2(compsDraft.comp_3) : null,
            active_comp_1: (compsDraft.active_comp_1 !== '' && compsDraft.active_comp_1 != null && !isNaN(Number(compsDraft.active_comp_1)) && Number(compsDraft.active_comp_1) > 0) ? round2(compsDraft.active_comp_1) : null,
            active_comp_2: (compsDraft.active_comp_2 !== '' && compsDraft.active_comp_2 != null && !isNaN(Number(compsDraft.active_comp_2)) && Number(compsDraft.active_comp_2) > 0) ? round2(compsDraft.active_comp_2) : null,
            active_comp_3: (compsDraft.active_comp_3 !== '' && compsDraft.active_comp_3 != null && !isNaN(Number(compsDraft.active_comp_3)) && Number(compsDraft.active_comp_3) > 0) ? round2(compsDraft.active_comp_3) : null,
            recommended_list_price: (compsDraft.recommended_list_price !== '' && compsDraft.recommended_list_price != null && !isNaN(Number(compsDraft.recommended_list_price)) && Number(compsDraft.recommended_list_price) > 0) ? round2(compsDraft.recommended_list_price) : null,
            apply_to_item: false
          };
          await saveComp(compPayload);
          savedComps = compPayload;
        } catch (compErr) {
          console.warn('[EditItemModal] Auto-saving comps on submit warning:', compErr);
        }
      }

      const res = await updateItem(item.id, payload);
      setSaveSuccess(true);
      setSuccess('Item updated successfully!');
      const merged = {
        ...item,
        ...payload,
        ...(savedComps || {}),
        ...(res?.item || res || {})
      };
      if (onUpdated) onUpdated(item.id, merged);

      setInitialForm(form);
      void loadSnapshotData();
      setTimeout(() => {
        onClose();
      }, 700);
    } catch (err) {
      setError(err.message || 'Failed to update item.');
    } finally {
      setSaving(false);
    }
  };

  // Form Submit Handler with Sold / leave-Sold preview safeguard
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.item_name.trim()) {
      setError('Item title & description is required.');
      setActiveTab('details');
      return;
    }
    const payload = buildMergedItemWritePayload(form);
    const statusTransitionTouchesSold = (
      (item.status !== 'Sold' && payload.status === 'Sold') ||
      (item.status === 'Sold' && payload.status !== 'Sold')
    );
    if (statusTransitionTouchesSold) {
      setSaving(true);
      setError('');
      try {
        const previewRes = await updateItem(item.id, { ...payload, dry_run: true });
        if (previewRes?.sale_effect) {
          setSaleConfirmState({ payload, saleEffect: previewRes.sale_effect });
          setSaving(false);
          return;
        }
      } catch (err) {
        setError(err.message || 'Failed to preview status transition.');
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    await commitSavePayload(payload);
  };

  const handleToggleVine = useCallback((nextVal) => {
    if (isVineLocked && !nextVal) return;
    updateField('is_vinescout', Boolean(nextVal));
    if (!nextVal && activeTab === 'vine') {
      setActiveTab('details');
    }
  }, [isVineLocked, activeTab]);

  // Single canonical readiness state shared across SummaryBar, TabNav, and Readiness tab
  const canonicalReadiness = useMemo(() => {
    return selectItemReadiness({
      completeness: snapshotData?.completeness || null,
      item,
      form,
      syncSettings,
      isSold
    });
  }, [snapshotData?.completeness, item, form, syncSettings, isSold]);

  if (!isOpen || !item) return null;

  const allCategories = Array.from(new Set([
    ...STANDARD_CATEGORIES,
    ...(categoryOptions || []),
    form.category
  ].filter(Boolean))).sort();

  const allPlatforms = Array.from(new Set([
    ...Object.keys(PLATFORM_FEE_PRESETS),
    ...(platformOptions || []),
    form.platform
  ].filter(Boolean)));

  const activeItemType = (form.item_type && ITEM_TYPE_PROFILES[form.item_type])
    ? form.item_type
    : resolveItemType(form.category, form.item_name, Boolean(form.is_vinescout));
  const activeProfile = ITEM_TYPE_PROFILES[activeItemType] || ITEM_TYPE_PROFILES[ITEM_TYPES.GENERAL_RESALE_MERCHANDISE];
  const isAutomotive = activeItemType === ITEM_TYPES.RETAIL_AUTOMOTIVE;
  const hasAuthOrMemData = Boolean(
    form.authenticator || form.cert_number || form.athlete_person || form.team_or_band || form.inscription
  );
  const showMemorabiliaSections = Boolean(activeProfile?.isMemorabilia || hasAuthOrMemData);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-1.5 sm:p-3 lg:p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={(e) => { if (e.target === e.currentTarget) handleClose(); }}
    >
      <div
        className="w-full max-w-[96vw] xl:max-w-[1440px] h-[94dvh] max-h-[94dvh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in zoom-in-95 duration-150"
        onClick={e => e.stopPropagation()}
      >
        {/* Sticky Header */}
        <EditModalHeader
          form={form}
          item={item}
          isDirty={isDirty}
          autoSaving={autoSaving}
          autoSavedTime={autoSavedTime}
          autoSaveError={autoSaveError}
          updateField={updateField}
          onClose={handleClose}
          trackStorageLocation={trackStorageLocation}
        />

        {/* Persistent Summary Chrome */}
        <EditModalSummaryBar
          form={form}
          item={item}
          sale={saleData || item.sale}
          reconciliation={reconData || item.reconciliation}
          livePricing={livePricing}
          completeness={snapshotData?.completeness || null}
          canonicalReadiness={canonicalReadiness}
          syncSettings={syncSettings}
          onSelectReadiness={() => selectTab('readiness')}
        />

        {/* Tab Navigation Strip */}
        <EditTabNav
          activeTab={activeTab}
          setActiveTab={selectTab}
          form={form}
          completeness={snapshotData?.completeness || null}
          canonicalReadiness={canonicalReadiness}
          isVine={isVine}
        />

        {/* Scrollable Form Body */}
        <form
          id="edit-item-form"
          onSubmit={handleSubmit}
          className="p-3 sm:p-4 overflow-y-auto flex-1 space-y-[var(--section-gap)] scrollbar-thin scrollbar-thumb-slate-800"
        >
          {activeTab === 'details' && (
            <EditTabDetails
              form={form}
              updateField={updateField}
              onApplyFields={(patch) => setForm(prev => ({ ...prev, ...patch }))}
              allCategories={allCategories}
              item={item}
              onSwitchTab={selectTab}
              activeFixGuide={activeFixGuide}
              onDismissFixGuide={handleDismissFixGuide}
              onBackToReadiness={handleBackToReadiness}
              onCompletenessRefresh={loadSnapshotData}
              descriptionSync={snapshotData?.description_sync || null}
              onReviewPush={form.ebay_listing_id && form.status !== 'Sold' ? () => handleOpenPushPreview(null) : undefined}
              trackShippingPackage={trackShippingPackage}
              trackStorageLocation={trackStorageLocation}
              isVineLocked={isVineLocked}
              onToggleVine={handleToggleVine}
              onPhotoStatusChange={setPhotoSyncStatus}
            />
          )}

          {activeTab === 'pricing' && (
            <EditTabFinancials
              key="pricing"
              section="pricing"
              form={form}
              updateField={updateField}
              item={item}
              liveFees={liveFees}
              livePricing={livePricing}
              compsDraft={compsDraft}
              updateCompDraft={updateCompDraft}
              handleSaveComps={handleSaveComps}
              sale={saleData || item.sale}
              reconciliation={reconData || item.reconciliation}
              allPlatforms={allPlatforms}
              onPlatformChange={handlePlatformChange}
              handleSyncWithEbay={handleSyncWithEbay}
              syncingEbay={syncingEbay}
              ebayListings={ebayListings}
              loadingEbayListings={loadingEbayListings}
              ebaySearch={ebaySearch}
              setEbaySearch={setEbaySearch}
              fetchActiveListings={fetchActiveListings}
              handlePairEbayListing={handlePairEbayListing}
              onBundleUpdated={async () => {
                try {
                  const res = await getItem(item.id);
                  if (res?.item && onUpdated) {
                    onUpdated(item.id, res.item, { bundleChanged: true });
                  }
                } catch (_) {}
              }}
              activeFixGuide={activeFixGuide}
              onDismissFixGuide={handleDismissFixGuide}
              onBackToReadiness={handleBackToReadiness}
              onSwitchTab={selectTab}
              snapshotData={snapshotData}
              acquisitionSlot={
                <AcquisitionCostCard
                  form={form}
                  item={item}
                  updateField={updateField}
                  handleFieldEdit={(k, v) => updateField(k, v)}
                  activeItemType={activeItemType}
                  showMemorabiliaSections={showMemorabiliaSections}
                />
              }
            />
          )}

          {activeTab === 'readiness' && (
            <EditTabReadiness
              item={item}
              form={form}
              aspectDefs={aspectDefs}
              aspectsLoading={aspectsLoading}
              categoryConditions={categoryConditions}
              capabilityFlags={oauthCapabilities}
              completeness={canonicalReadiness.completeness || snapshotData?.completeness || null}
              canonicalReadiness={canonicalReadiness}
              descriptionSync={snapshotData?.description_sync || null}
              loading={snapshotLoading}
              error={snapshotError}
              highlightDeductionCodes={highlightDeductionCodes}
              onFixDeduction={handleStartGuidedFix}
              onJumpToField={handleJumpToChecklistField}
              onSwitchTab={selectTab}
              onRefreshCompleteness={loadSnapshotData}
            />
          )}

          {activeTab === 'listing' && (
            <EditTabListing
              key="listing"
              item={item}
              form={form}
              updateField={updateField}
              onApplyFields={handleApplyFieldsWithBaseline}
              categoryConditionsProp={categoryConditions}
              aspectDefsProp={aspectDefs}
              aspectsLoadingProp={aspectsLoading}
              aspectsErrorProp={aspectsError}
              capabilityFlags={oauthCapabilities}
              liveFees={liveFees}
              livePricing={livePricing}
              compsDraft={compsDraft}
              updateCompDraft={updateCompDraft}
              handleSaveComps={handleSaveComps}
              snapshotData={snapshotData}
              compsSlot={
                <EditTabComps
                  item={item}
                  form={form}
                  compsDraft={compsDraft}
                  updateCompDraft={updateCompDraft}
                  handleFetchLiveComps={handleFetchLiveComps}
                  handleSaveComps={handleSaveComps}
                  handleLookupEbayItem={handleLookupEbayItem}
                  minSellPrice={livePricing.breakEvenFloor || item.min_sell_price}
                  onSwitchTab={selectTab}
                  snapshotData={snapshotData}
                  snapshotLoading={snapshotLoading}
                  snapshotError={snapshotError}
                  onReloadSnapshots={loadSnapshotData}
                  onPriceApplied={(row) => {
                    if (row?.new_price != null) {
                      const roundedNew = round2(row.new_price);
                      setForm(prev => ({ ...prev, current_list_price: formatCurrencyInput(roundedNew) }));
                      onUpdated?.(item.id, { current_list_price: roundedNew });
                    }
                  }}
                />
              }
              sale={saleData || item.sale}
              reconciliation={reconData || item.reconciliation}
              allPlatforms={allPlatforms}
              onPlatformChange={handlePlatformChange}
              handleSyncWithEbay={handleSyncWithEbay}
              syncingEbay={syncingEbay}
              ebayListings={ebayListings}
              loadingEbayListings={loadingEbayListings}
              ebaySearch={ebaySearch}
              setEbaySearch={setEbaySearch}
              fetchActiveListings={fetchActiveListings}
              handlePairEbayListing={handlePairEbayListing}
              platformListings={platformListings}
              setPlatformListings={setPlatformListings}
              loadingPlatformListings={loadingPlatformListings}
              onBundleUpdated={async () => {
                try {
                  const res = await getItem(item.id);
                  if (res?.item && onUpdated) {
                    onUpdated(item.id, res.item, { bundleChanged: true });
                  }
                } catch (_) {}
              }}
              descriptionSync={snapshotData?.description_sync || null}
              conditionDescriptionSync={snapshotData?.condition_description_sync || null}
              aspectsSync={snapshotData?.aspects_sync || null}
              onRequestPushPreview={handleOpenPushPreviewForSection}
              onRegisterListingFooter={handleRegisterListingFooter}
              onLatestEbayHtml={(html) => { latestEbayHtmlRef.current = html; }}
              onListingCreated={(created) => {
                if (created?.id && onUpdated) {
                  onUpdated(created.id, created);
                }
              }}
              onSwitchTab={selectTab}
              activeFixGuide={activeFixGuide}
              onDismissFixGuide={handleDismissFixGuide}
              onBackToReadiness={handleBackToReadiness}
              activeItemType={activeItemType}
              isAutomotive={isAutomotive}
              photoSyncStatus={photoSyncStatus}
              onManagePhotos={() => {
                selectTab('details');
                setTimeout(() => {
                  const el = document.getElementById('item-photo-manager');
                  if (el && typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }
                }, 80);
              }}
            />
          )}

          {activeTab === 'activity' && (
            <div className="space-y-4">
              <EditTabPerformance
                item={item}
                form={form}
                analytics={analytics}
                loadingAnalytics={loadingAnalytics}
                analyticsError={analyticsError}
                analyticsRange={analyticsRange}
                setAnalyticsRange={setAnalyticsRange}
                onFetchAnalytics={handleFetchAnalytics}
              />
              <EditTabHistory
                item={item}
                currentPricing={{
                  listPrice: livePricing.listPrice,
                  breakEvenFloor: livePricing.breakEvenFloor
                }}
                onAfterUndo={async () => {
                  try {
                    const res = await getItem(item.id);
                    if (res?.item) {
                      const refreshed = buildFormFromItem(res.item);
                      setForm(refreshed);
                      setInitialForm(refreshed);
                      onUpdated?.(item.id, res.item);
                    }
                  } catch (_) {}
                }}
              />
            </div>
          )}

          {activeTab === 'vine' && isVine && (
            <EditTabVineScout
              form={form}
              updateField={updateField}
              item={item}
            />
          )}
        </form>

        {/* Sticky Footer */}
        <EditModalFooter
          form={form}
          item={item}
          isDirty={isDirty}
          saving={saving}
          saveSuccess={saveSuccess}
          error={error}
          success={success}
          onClose={handleClose}
          listingFooterActions={activeTab === 'listing' && !isSold ? {
            pushLabel: listingFooterMeta.pushLabel,
            pushBusy: listingFooterMeta.pushBusy,
            previewDisabled: listingFooterMeta.previewDisabled || !form.ebay_listing_id,
            pushDisabled: listingFooterMeta.pushDisabled,
            onPreviewFullDiff: () => { void handleOpenPushPreview(null); },
            onPushFinalToEbay: () => {
              if (listingPushHandlerRef.current) {
                void listingPushHandlerRef.current();
              } else {
                void handleOpenPushPreview(null);
              }
            }
          } : null}
        />
      </div>

      <SyncDiffModal
        isOpen={syncDiffOpen}
        item={syncDiffItem || item}
        direction={syncDiffDirection}
        pushPatch={syncDiffDirection === 'push' ? pushDiffPatch : undefined}
        initialSection={syncDiffInitialSection}
        allowDirectionSwitch={true}
        onClose={() => {
          setSyncDiffOpen(false);
          setSyncDiffItem(null);
          setPushDiffPatch(null);
          setSyncDiffInitialSection(null);
        }}
        onApplied={(res) => {
          if (res?.item) {
            const refreshed = buildFormFromItem(res.item);
            setForm(refreshed);
            setInitialForm(refreshed);
            onUpdated?.(item.id, res.item, { fromEbaySync: true });
          }
          void loadSnapshotData();
          setSuccess(res?.message || 'Applied diff successfully.');
        }}
      />

      <ConfirmModal
        isOpen={Boolean(saleConfirmState)}
        title={saleConfirmState?.saleEffect?.action === 'delete_sale' ? 'Confirm Sale Deletion' : 'Confirm Sale Record Creation'}
        message={saleConfirmState?.saleEffect?.message || 'Confirm status change?'}
        confirmLabel={saleConfirmState?.saleEffect?.action === 'delete_sale' ? 'Delete Sale & Change Status' : 'Confirm & Save Sold'}
        variant="danger"
        loading={saving}
        onConfirm={async () => {
          const pending = saleConfirmState?.payload;
          setSaleConfirmState(null);
          if (pending) await commitSavePayload(pending);
        }}
        onCancel={() => setSaleConfirmState(null)}
      />

      <ConfirmModal
        isOpen={showDiscardConfirm}
        title="Discard Unsaved Changes"
        message="You have unsaved changes on this item. Are you sure you want to discard your edits and close?"
        confirmLabel="Discard & Close"
        variant="warning"
        onConfirm={() => {
          setShowDiscardConfirm(false);
          onClose();
        }}
        onCancel={() => setShowDiscardConfirm(false)}
      />
    </div>
  );
}
