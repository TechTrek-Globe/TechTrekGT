import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Sparkles, Loader2, CheckCircle2, AlertCircle, Globe, ExternalLink,
  DollarSign, ShieldAlert, TrendingUp, ShoppingBag, RefreshCw, Search,
  X, Calendar, Unlink, Link2, Edit2, Zap, ChevronDown, ChevronUp,
  FileText, ArrowUpRight, AlertTriangle, Check, RotateCcw, Info, ShieldCheck,
  Image as ImageIcon
} from 'lucide-react';
import {
  generateEbayCopy,
  generateFacebookCopy,
  generateWhatnotCopy,
  generateMercariCopy,
  generateReverbCopy,
  stripInternalTrackingNotes,
  sanitizeListingHtml
} from '../../utils/listingCopyGenerator';
import {
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length
} from '../../utils/platformListingRules';
import { getSmartListingWindow } from '../../utils/itemCategories';
import {
  resolveInventoryConditionEnum,
  buildConditionPolicyOptions,
  matchConditionOption,
  pickAllowedConditionLabel
} from '../../../functions/utils/ebayConditionPolicy.js';
import {
  normalizeAspectDefs,
  coerceAspectValue,
  sanitizeAspectValues,
  findMissingRequiredAspects,
  mergeAspectPrefill,
  normalizeAspectsForPayload,
  buildPushAspectsPatch,
  cleanAspectKeyDisplay,
  dedupeAspectMapKeys
} from '../../utils/ebayAspectsForm';
import { resolveOutpostComparableAspects } from '../../../functions/utils/ebayAspects.js';
import { resolveCategoryPathForId, roundTargetNet } from '../../utils/ebayEnrichment';
import { EBAY_FIELD_LIMITS } from '../../utils/ebayFieldLimits';
import { validateSpecsAgainstCanonical } from '../../utils/aiGuardrails';
import { cleanBrandValue } from '../../utils/ebayTemplate';
import { getFbPickupArea, setFbPickupArea as persistFbPickupArea } from '../../utils/userSettings';
import {
  fetchEbayCategoryConditions,
  fetchEbayTaxonomySuggest,
  fetchEbayTaxonomyAspects,
  generateScopedAiListingApi,
  createEbayListingApi,
  upsertItemPlatformListing,
  deleteItemPlatformListing,
  previewMigrateEbayListing,
  executeMigrateEbayListing,
  previewRelistEbayItem,
  executeRelistEbayItem,
  syncOperationsPromotions,
  previewOperationsPromotions,
  applyOperationsPromotions,
  updateItem
} from '../../utils/auctionApi';
import {
  AI_SCOPE_IDS,
  AI_SCOPES,
  isValidAiScope,
  buildScopeDiffEntries,
  applyScopedProposalToState,
  applyChannelTitlePick
} from '../../utils/aiScopes';
import { ALL_STATUSES, LISTING_FORMATS } from '../../utils/constants';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_EST_SHIPPING_COST,
  enforceMinShippingCost
} from '../../../functions/utils/constants.js';
import { fmtCurrency, formatPercent, formatCurrencyInput, formatDecimalInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { computeItemSummaryMetrics } from '../../utils/itemSummaryMetrics';
import { computeTargetPriceFromMargin, compareChannelEconomics } from '../../utils/feeEngine';
import { filterCompOutliers, evaluateApplyPriceGuard } from '../../../functions/utils/pricingComps.js';
import { getEbayPublishAction } from '../../../functions/utils/syncModel.js';
import { resolveListingPriceWithSource, resolveSingleSuggestedPrice, extractMarketPriceContext } from '../../utils/listingPrice';
import { WorkspaceAiPanel } from '../listing/WorkspaceAiPanel';
import { EbayTitleBuilder } from '../listing/EbayTitleBuilder';
import { EbayCategoryPicker } from '../listing/EbayCategoryPicker';
import { EbayAspectFields } from '../listing/EbayAspectFields';
import { evaluateCategoryChecklist } from '../../utils/categoryChecklist';
import { ListingPreviewPane } from '../listing/ListingPreviewPane';
import { FacebookListingPanel } from '../listing/FacebookListingPanel';
import { PlatformQuickCopyPanels } from '../listing/PlatformQuickCopyPanels';
import { CrossChannelSyncBar, TAB_TO_PLATFORM_NAME } from '../listing/CrossChannelSyncBar';
import { PlatformListingsCard } from './PlatformListingsCard';
import { BundleTieCard } from './BundleTieCard';
import { GuidedFixBanner } from './GuidedFixBanner';
import { EditTabFinancials } from './EditTabFinancials';
import { ConfirmModal } from '../ui/ConfirmModal';

const COPY_ANCHOR_IDS = new Set([
  'fix-anchor-listing-specs',
  'fix-anchor-ebay-specifics'
]);

function normalizeText(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEbayId(input) {
  if (!input) return null;
  const clean = String(input).trim();
  const m = clean.match(/(?:itm\/|item=|\b)(\d{12})\b/);
  return m ? m[1] : null;
}

function parseKvLines(text) {
  if (!text || !String(text).trim()) return [];
  return String(text).split('\n').map(line => {
    const idx = line.indexOf(':');
    if (idx === -1) return null;
    return { label: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
  }).filter(Boolean);
}

function hydrateAspectMap(rawAspects) {
  return dedupeAspectMapKeys(rawAspects);
}

export function PromotedListingsPanel({
  item,
  form,
  isSold = false,
  promotedRate = 0,
  initialCapabilities = null,
  onRateSynced
}) {
  const [capabilities, setCapabilities] = useState(initialCapabilities);
  const [syncing, setSyncing] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [previewModal, setPreviewModal] = useState(null);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const applyGuardRef = useRef(false);

  const isLinked = Boolean(form?.ebay_listing_id || item?.ebay_listing_id);
  const isLocked = isSold || ['Sold', 'Returned', 'Returned / Refunded'].includes(String(form?.status || item?.status || ''));
  const hasPermission = capabilities ? Boolean(capabilities.promotions_write) : true;
  const actionsEnabled = capabilities ? Boolean(capabilities.actions_enabled) : true;

  let badgeLabel = promotedRate > 0 ? 'Active' : 'Not promoted';
  let badgeClass = promotedRate > 0
    ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
    : 'bg-slate-800 text-slate-300 border-slate-700';
  if (isLocked) {
    badgeLabel = 'Sold - locked';
    badgeClass = 'bg-slate-800 text-slate-400 border-slate-700';
  } else if (capabilities && !capabilities.promotions_write) {
    badgeLabel = 'Needs permission update';
    badgeClass = 'bg-amber-500/15 text-amber-200 border-amber-500/35';
  } else if (capabilities && !capabilities.actions_enabled) {
    badgeLabel = 'Temporarily paused';
    badgeClass = 'bg-slate-800 text-amber-200 border-slate-700';
  }

  useEffect(() => {
    if (!previewModal) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !applying) {
        setPreviewModal(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewModal, applying]);

  const handleRefreshFromEbay = async () => {
    if (!item?.id || isLocked || !isLinked) return;
    setSyncing(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await syncOperationsPromotions({ item_ids: [item.id] });
      if (res?.capabilities) setCapabilities(res.capabilities);
      if (res?.degraded) {
        setStatusMsg(res.message || 'Available after updating eBay permissions');
        return;
      }
      const matched = Array.isArray(res?.items) ? res.items.find(x => x.item_id === item.id) : null;
      if (matched && matched.live_rate_pct != null) {
        onRateSynced?.(matched.live_rate_pct);
      }
      setStatusMsg(res?.message || 'Checked promoted ad rate on eBay.');
    } catch (e) {
      setErrorMsg(e?.message || 'Could not refresh ad rate from eBay right now.');
    } finally {
      setSyncing(false);
    }
  };

  const handleOpenPreview = async () => {
    if (!item?.id || isLocked || !isLinked) return;
    setPreviewLoading(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const nextRate = Number(promotedRate) || 0;
      const action = nextRate === 0 ? 'remove' : 'set_rate';
      const res = await previewOperationsPromotions({
        item_ids: [item.id],
        action,
        proposed_rate_pct: nextRate
      });
      if (res?.capabilities) setCapabilities(res.capabilities);
      const freshKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `promo-${Date.now()}`;
      setIdempotencyKey(freshKey);
      setPreviewModal(res);
    } catch (e) {
      setErrorMsg(e?.message || 'Could not preview ad rate change right now.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmApply = async () => {
    if (!previewModal || applyGuardRef.current || applying) return;
    applyGuardRef.current = true;
    setApplying(true);
    setErrorMsg('');
    try {
      const res = await applyOperationsPromotions({
        preview_token: previewModal.preview_token,
        confirmed: true,
        idempotency_key: idempotencyKey,
        item_ids: [item.id]
      });
      setStatusMsg(res?.message || 'Updated promoted ad rate.');
      setPreviewModal(null);
    } catch (e) {
      setErrorMsg(e?.message || 'Could not update ad rate right now. Nothing was sent to eBay.');
      setPreviewModal(null);
    } finally {
      setApplying(false);
      applyGuardRef.current = false;
    }
  };

  const firstItem = previewModal?.items?.[0] || null;

  return (
    <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2.5" data-testid="promoted-listings-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold text-slate-200">Promoted Listings</span>
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${badgeClass}`}>
              {badgeLabel}
            </span>
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Promoted Listings boost visibility on eBay. Preview shows the exact ad fee and profit before anything changes. Checking rates costs $0.00; ad fees apply only when a promoted item sells.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={handleRefreshFromEbay}
            disabled={syncing || isLocked || !isLinked || !hasPermission}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
          >
            {syncing ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
            Refresh from eBay
          </button>
          <button
            type="button"
            onClick={handleOpenPreview}
            disabled={previewLoading || isLocked || !isLinked}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/40 flex items-center gap-1 disabled:opacity-50 cursor-pointer"
          >
            {previewLoading && <Loader2 className="w-3 h-3 animate-spin" />}
            Preview ad rate change
          </button>
        </div>
      </div>

      {capabilities && !capabilities.promotions_write && (
        <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-500/30 text-[11px] text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>Available after updating eBay permissions</span>
          <a href="/outpost/settings?tab=integrations" className="font-bold underline hover:text-amber-100">
            Open Settings
          </a>
        </div>
      )}

      {capabilities && capabilities.promotions_write && !actionsEnabled && (
        <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-300">
          Updating promoted ad rates from Outpost is temporarily turned off. Your local profit estimates stay available.
        </div>
      )}

      {statusMsg && (
        <div className="text-[11px] text-emerald-300 flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="text-[11px] text-rose-300 flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {previewModal && firstItem && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Preview ad rate change"
        >
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-sm font-black text-white">Confirm ad rate change</h4>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Review the projected ad fee and net profit before confirming.
                </p>
              </div>
              <button
                type="button"
                onClick={() => !applying && setPreviewModal(null)}
                aria-label="Close preview"
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-3 space-y-2 text-xs font-mono">
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Ad rate</span>
                <span className="text-white font-bold">
                  {Number(firstItem.current_rate_pct).toFixed(1)}% -&gt; {Number(firstItem.proposed_rate_pct).toFixed(1)}%
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Projected ad spend</span>
                <span className="text-amber-300 font-bold">
                  ${Number(firstItem.projected_ad_spend_usd).toFixed(2)} ({firstItem.ad_spend_delta_usd >= 0 ? '+' : ''}${Number(firstItem.ad_spend_delta_usd).toFixed(2)})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Projected net profit</span>
                <span className={firstItem.projected_net_profit_usd >= 0 ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                  ${Number(firstItem.projected_net_profit_usd).toFixed(2)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Break-even floor</span>
                <span className="text-slate-200">
                  ${Number(firstItem.floor_price_usd).toFixed(2)} (diff: {firstItem.profit_vs_floor_usd >= 0 ? '+' : ''}${Number(firstItem.profit_vs_floor_usd).toFixed(2)})
                </span>
              </div>
            </div>

            {previewModal.soft_warning && (
              <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-500/35 text-[11px] text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
                <span>{previewModal.soft_warning}</span>
              </div>
            )}

            {firstItem.below_floor && (
              <div className="p-2.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                <span>{firstItem.below_floor_warning || 'This ad rate drops your profit below your break-even floor.'}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPreviewModal(null)}
                disabled={applying}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmApply}
                disabled={applying || (capabilities && !capabilities.promotions_write)}
                className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function EditTabListing({
  item,
  form,
  updateField,
  onApplyFields,
  liveFees,
  livePricing: livePricingProp,
  compsDraft,
  updateCompDraft,
  handleSaveComps,
  compsSlot = null,
  sale,
  reconciliation,
  allPlatforms = [],
  onPlatformChange,
  handleSyncWithEbay,
  syncingEbay = false,
  ebayListings = [],
  loadingEbayListings = false,
  ebaySearch = '',
  setEbaySearch,
  fetchActiveListings,
  handlePairEbayListing,
  platformListings = [],
  setPlatformListings,
  loadingPlatformListings = false,
  onBundleUpdated,
  descriptionSync = null,
  conditionDescriptionSync = null,
  aspectsSync = null,
  onRequestPushPreview,
  onLatestEbayHtml,
  onListingCreated,
  onSwitchTab,
  activeFixGuide = null,
  onDismissFixGuide,
  onBackToReadiness,
  activeItemType,
  isAutomotive = false,
  snapshotData = null,
  photoSyncStatus = null,
  onManagePhotos,
  categoryConditionsProp = undefined,
  aspectDefsProp = undefined,
  aspectsLoadingProp = undefined,
  aspectsErrorProp = undefined,
  capabilityFlags = null
}) {
  // All hooks must stay above every early return (React Error #310 guard)
  const [platform, setPlatform] = useState('ebay');
  const [format, setFormat] = useState('html_preview');
  const [copiedField, setCopiedField] = useState('');
  const [showCopyFields, setShowCopyFields] = useState(() =>
    Boolean(COPY_ANCHOR_IDS.has(activeFixGuide?.anchorId))
  );
  const [showPolicies, setShowPolicies] = useState(false);

  // Unified AI panel state (4 contractual scopes, preview before apply)
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiScope, setAiScope] = useState(AI_SCOPE_IDS.DESCRIPTION_ONLY);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiPendingProposal, setAiPendingProposal] = useState(null);
  const [aiAppliedNotice, setAiAppliedNotice] = useState('');
  const [aiPickedTitles, setAiPickedTitles] = useState({});
  const [aiPlatformPayloads, setAiPlatformPayloads] = useState({});
  const aiRequestIdRef = useRef(0);

  // Facebook studio local preferences
  const [fbDeliveryMode, setFbDeliveryMode] = useState('local_and_shipping');
  const [fbPickupArea, setFbPickupArea] = useState(() => getFbPickupArea());
  const [fbCustomLocalPrice, setFbCustomLocalPrice] = useState('');
  const [fbCopyNotice, setFbCopyNotice] = useState('');

  // eBay category taxonomy, condition policy, descriptors, aspects
  const [categoryConditions, setCategoryConditions] = useState(null);
  const [loadingCategoryConditions, setLoadingCategoryConditions] = useState(false);
  const [categorySuggestions, setCategorySuggestions] = useState([]);
  const [loadingCategorySuggest, setLoadingCategorySuggest] = useState(false);
  const [aspectDefs, setAspectDefs] = useState([]);
  const [aspectsLoading, setAspectsLoading] = useState(false);
  const [aspectsError, setAspectsError] = useState('');
  const conditionPolicyReqIdRef = useRef(0);
  const aspectsReqIdRef = useRef(0);
  const aspectTouchedRef = useRef(new Set());
  const aspectClearedRef = useRef(new Set(
    Array.isArray(form?.ebay_aspects_cleared) ? form.ebay_aspects_cleared.map(k => String(k || '').trim()).filter(Boolean) : []
  ));
  const descriptorTouchedRef = useRef(new Set());

  // Channels & Push state
  const [pairingMode, setPairingMode] = useState('browse');
  const [manualInput, setManualInput] = useState('');
  const [manualError, setManualError] = useState('');
  const [isPairingManual, setIsPairingManual] = useState(false);
  const [showChangePicker, setShowChangePicker] = useState(false);
  const [migratePreviewLoading, setMigratePreviewLoading] = useState(false);
  const [migrateExecuting, setMigrateExecuting] = useState(false);
  const [migratePreview, setMigratePreview] = useState(null);
  const [migrateMsg, setMigrateMsg] = useState(null);
  const [relistPreviewLoading, setRelistPreviewLoading] = useState(false);
  const [relistExecuting, setRelistExecuting] = useState(false);
  const [relistPreview, setRelistPreview] = useState(null);
  const [relistMsg, setRelistMsg] = useState(null);
  const [publishingEbay, setPublishingEbay] = useState(false);
  const [publishResult, setPublishResult] = useState(null);
  const [republishConfirmOpen, setRepublishConfirmOpen] = useState(false);
  const [appliedSuggested, setAppliedSuggested] = useState(false);

  const isSold = form?.status === 'Sold' || item?.status === 'Sold';
  const isEbaySynced = Boolean(form?.ebay_listing_id);
  const ebayCategoryId = String(form?.category_id || '').trim();
  const ebayCategoryPath = String(form?.category_path || '').trim();
  const aspectValues = useMemo(() => hydrateAspectMap(form?.ebay_aspects), [form?.ebay_aspects]);
  const channelMeta = useMemo(
    () => (form?.channel_meta && typeof form.channel_meta === 'object' ? form.channel_meta : {}),
    [form?.channel_meta]
  );
  const customEbayTitle = String(form?.ebay_title || '');
  const customChannelTitles = useMemo(() => ({
    facebook: String(channelMeta.facebook?.custom_title || ''),
    mercari: String(channelMeta.mercari?.custom_title || ''),
    whatnot: String(channelMeta.whatnot?.custom_title || ''),
    reverb: String(channelMeta.reverb?.custom_title || '')
  }), [channelMeta]);

  useEffect(() => {
    if (COPY_ANCHOR_IDS.has(activeFixGuide?.anchorId)) {
      setShowCopyFields(true);
    }
  }, [activeFixGuide?.anchorId]);

  useEffect(() => {
    aspectClearedRef.current = new Set(
      Array.isArray(form?.ebay_aspects_cleared)
        ? form.ebay_aspects_cleared.map(k => String(k || '').trim()).filter(Boolean)
        : []
    );
  }, [item?.id]);

  // Reset transient AI/publish messages when switching items
  useEffect(() => {
    aiRequestIdRef.current += 1;
    setAiPanelOpen(false);
    setAiRunning(false);
    setAiError('');
    setAiPendingProposal(null);
    setAiAppliedNotice('');
    setAiPickedTitles({});
    setAiPlatformPayloads({});
    setPublishResult(null);
    setMigratePreview(null);
    setMigrateMsg(null);
    setRelistPreview(null);
    setRelistMsg(null);
    aspectTouchedRef.current = new Set();
    descriptorTouchedRef.current = new Set();
  }, [item?.id]);

  // Category condition policy fetch (skipped when EditItemModal provides shared state)
  useEffect(() => {
    if (categoryConditionsProp !== undefined) return undefined;
    if (isSold || !/^\d{1,14}$/.test(ebayCategoryId)) {
      setCategoryConditions(null);
      setLoadingCategoryConditions(false);
      return undefined;
    }
    const reqId = ++conditionPolicyReqIdRef.current;
    setLoadingCategoryConditions(true);
    const timer = setTimeout(() => {
      fetchEbayCategoryConditions(ebayCategoryId)
        .then(res => {
          if (reqId !== conditionPolicyReqIdRef.current) return;
          setCategoryConditions(res && typeof res === 'object' ? res : null);
          const resolvedPath = resolveCategoryPathForId(ebayCategoryId, { conditions: res });
          if (resolvedPath && (!ebayCategoryPath || (!ebayCategoryPath.includes(' > ') && resolvedPath.includes(' > ')))) {
            if (onApplyFields) {
              onApplyFields({ category_path: resolvedPath }, { hydrateBaseline: true });
            } else {
              updateField('category_path', resolvedPath);
            }
          }
        })
        .catch(() => {
          if (reqId !== conditionPolicyReqIdRef.current) return;
          setCategoryConditions(null);
        })
        .finally(() => {
          if (reqId === conditionPolicyReqIdRef.current) setLoadingCategoryConditions(false);
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [ebayCategoryId, item?.id, isSold, categoryConditionsProp]);

  const aspectItemFieldState = useMemo(() => ({
    athlete: form?.athlete_person || '',
    team_or_band: form?.team_or_band || '',
    sport_genre: form?.sport_genre || '',
    authenticator: form?.authenticator || '',
    cert_number: form?.cert_number || '',
    inscription: form?.inscription || '',
    size: form?.size || '',
    brand: form?.brand || '',
    color: form?.color || '',
    jersey_number: form?.jersey_number || '',
    card_set: form?.card_set || '',
    card_year: form?.card_year || '',
    card_number: form?.card_number || '',
    parallel_serial: form?.parallel_serial || '',
    specs: form?.specs || '',
    isCustomJersey: Boolean(form?.is_custom_jersey),
    isPickguardSignedGuitar: Boolean(form?.is_pickguard_guitar)
  }), [
    form?.athlete_person, form?.team_or_band, form?.sport_genre, form?.authenticator,
    form?.cert_number, form?.inscription, form?.size, form?.brand, form?.color,
    form?.jersey_number, form?.card_set, form?.card_year, form?.card_number,
    form?.parallel_serial, form?.specs, form?.is_custom_jersey, form?.is_pickguard_guitar
  ]);

  // Taxonomy aspects fetch (skipped when EditItemModal provides shared state)
  useEffect(() => {
    if (aspectDefsProp !== undefined) return undefined;
    if (isSold || !/^\d{1,14}$/.test(ebayCategoryId)) {
      setAspectDefs([]);
      setAspectsLoading(false);
      setAspectsError('');
      return undefined;
    }
    const reqId = ++aspectsReqIdRef.current;
    let cancelled = false;
    setAspectsLoading(true);
    setAspectsError('');
    fetchEbayTaxonomyAspects(ebayCategoryId)
      .then(res => {
        if (cancelled || reqId !== aspectsReqIdRef.current) return;
        const defs = normalizeAspectDefs(res?.required, res?.recommended);
        setAspectDefs(defs);
        const requiredNames = defs.filter(d => d.required).map(d => d.name);
        if (onApplyFields) {
          const merged = mergeAspectPrefill(defs, {
            existing: aspectValues,
            specs: form?.specs || '',
            itemState: aspectItemFieldState,
            isTouched: name => aspectTouchedRef.current.has(name),
            clearedKeys: aspectClearedRef.current
          });
          onApplyFields({
            ebay_aspects: merged,
            ebay_aspects_required: requiredNames
          }, { hydrateBaseline: true });
        }
      })
      .catch(err => {
        if (cancelled || reqId !== aspectsReqIdRef.current) return;
        setAspectDefs([]);
        setAspectsError(err?.message || 'Failed to load eBay item specifics for this category.');
      })
      .finally(() => {
        if (!cancelled && reqId === aspectsReqIdRef.current) setAspectsLoading(false);
      });
    return () => { cancelled = true; };
  }, [ebayCategoryId, item?.id, isSold, aspectDefsProp]);

  const effectiveCategoryConditions = categoryConditionsProp !== undefined ? categoryConditionsProp : categoryConditions;
  const effectiveAspectDefs = aspectDefsProp !== undefined ? aspectDefsProp : aspectDefs;
  const effectiveAspectsLoading = aspectsLoadingProp !== undefined ? aspectsLoadingProp : aspectsLoading;
  const effectiveAspectsError = aspectsErrorProp !== undefined ? aspectsErrorProp : aspectsError;

  const categoryChecklist = useMemo(
    () => evaluateCategoryChecklist({
      item,
      form,
      aspectDefs: effectiveAspectDefs,
      categoryConditions: effectiveCategoryConditions,
      capabilityFlags
    }),
    [item, form, effectiveAspectDefs, effectiveCategoryConditions, capabilityFlags]
  );

  const policyOptions = useMemo(() => buildConditionPolicyOptions(effectiveCategoryConditions), [effectiveCategoryConditions]);
  const matchedPolicyOption = useMemo(
    () => (policyOptions.length > 0 ? matchConditionOption(effectiveCategoryConditions, form?.item_condition || '') : null),
    [policyOptions, effectiveCategoryConditions, form?.item_condition]
  );
  const conditionDescriptorDefs = useMemo(
    () => (matchedPolicyOption && Array.isArray(matchedPolicyOption.condition_descriptors)
      ? matchedPolicyOption.condition_descriptors
      : []),
    [matchedPolicyOption]
  );
  const conditionDescriptorValues = form?.condition_descriptors?.values || {};
  const conditionDescriptorInfo = form?.condition_descriptors?.additional_info || {};

  // Canonical price resolution with source labeling (fixes blank Listed price)
  const resolvedListingPrice = useMemo(() => resolveListingPriceWithSource({
    item,
    form,
    platformListings,
    platform: TAB_TO_PLATFORM_NAME[platform] || form?.platform || 'eBay'
  }), [item, form, platformListings, platform]);

  // Derived financial metrics from shared canonical helper
  const summaryMetrics = useMemo(() => computeItemSummaryMetrics({
    item,
    form: {
      ...form,
      current_list_price: resolvedListingPrice.formatted || form?.current_list_price || ''
    },
    sale,
    reconciliation,
    livePricing: livePricingProp
  }), [item, form, resolvedListingPrice.formatted, sale, reconciliation, livePricingProp]);

  const {
    sellPrice,
    shippingCharged,
    isFreeShipping,
    basePrice,
    landedCost,
    breakEvenFloor,
    floorSpread,
    floorSpreadPct
  } = summaryMetrics;

  const estShippingCost = enforceMinShippingCost(form?.est_shipping_cost);
  const targetMarginPctNum = parseFloat(form?.target_margin_pct) || 15;
  const targetMarginPct = targetMarginPctNum / 100;
  const platformFeePct = (parseFloat(form?.platform_fee_pct) || DEFAULT_PLATFORM_FEE_PCT * 100) / 100;
  const promotedRate = parseFloat(form?.ebay_promoted_rate) || 0;
  const platformFlatFee = parseFloat(form?.platform_flat_fee) || DEFAULT_PLATFORM_FLAT_FEE;

  const targetAskingPrice = computeTargetPriceFromMargin(
    landedCost,
    targetMarginPct,
    platformFeePct,
    promotedRate,
    estShippingCost,
    platformFlatFee,
    shippingCharged
  );

  const soldVals = [compsDraft?.comp_1, compsDraft?.comp_2, compsDraft?.comp_3]
    .filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0)
    .map(Number);
  const activeCompVals = [compsDraft?.active_comp_1, compsDraft?.active_comp_2, compsDraft?.active_comp_3]
    .filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0)
    .map(Number);
  const marketPriceCtx = useMemo(() => extractMarketPriceContext({
    compsDraft,
    snapshotData,
    soldSlots: soldVals,
    activeSlots: activeCompVals
  }), [compsDraft, snapshotData, soldVals, activeCompVals]);
  const compsRecommended = marketPriceCtx.compsRecommended;
  const soldFilteredForGuard = filterCompOutliers(soldVals, { anchorPrice: resolvedListingPrice.price || item?.current_list_price, dedupe: true });

  // Single suggested price with plain-language basis
  const singleSuggested = useMemo(() => resolveSingleSuggestedPrice({
    compsRecommended,
    targetAskingPrice,
    storedSuggestedPrice: item?.suggested_list_price,
    soldCount: marketPriceCtx.soldCount,
    activeCount: marketPriceCtx.activeCount,
    landedMedian: marketPriceCtx.landedMedian,
    targetMarginPct: targetMarginPctNum
  }), [compsRecommended, targetAskingPrice, item?.suggested_list_price, marketPriceCtx.soldCount, marketPriceCtx.activeCount, marketPriceCtx.landedMedian, targetMarginPctNum]);

  const suggestedApplyGuard = evaluateApplyPriceGuard({
    targetPrice: singleSuggested.price,
    item: { ...item, ...form },
    minSellPrice: breakEvenFloor || item?.min_sell_price,
    soldAvg: soldFilteredForGuard.avg,
    median: soldFilteredForGuard.median
  });

  const channelEconomics = useMemo(() => compareChannelEconomics({
    current_list_price: sellPrice,
    unit_price: basePrice,
    true_total_cost: landedCost,
    buyer_shipping_cost: shippingCharged,
    est_shipping_cost: estShippingCost,
    platform_fee_pct: platformFeePct,
    platform_flat_fee: platformFlatFee,
    ebay_promoted_rate: promotedRate
  }), [sellPrice, basePrice, landedCost, shippingCharged, estShippingCost, platformFeePct, platformFlatFee, promotedRate]);

  // Generation options & copy output across all 5 channels
  const parsedSpecs = useMemo(() => parseKvLines(form?.specs), [form?.specs]);
  const parsedCompatibility = useMemo(() => parseKvLines(form?.compatibility), [form?.compatibility]);
  const effectiveDescription = form?.condition_notes || form?.condition_subheader || '';

  const generationOptions = useMemo(() => {
    if (!item) return {};
    return {
      enforcePlatformRules: true,
      itemType: form?.item_type || item.item_type,
      title: form?.item_name || item.item_name,
      brand: form?.brand || '',
      productType: form?.category || item.category || '',
      model: form?.model || item.model || undefined,
      conditionHeader: form?.condition_header || '',
      conditionSubheader: form?.condition_subheader || form?.condition_notes || '',
      condition: form?.item_condition || 'Like New',
      features: form?.features || '',
      specs: parsedSpecs,
      compatibility: parsedCompatibility,
      description: stripInternalTrackingNotes(effectiveDescription),
      includedInSale: form?.included_in_sale || '',
      shippingPolicy: form?.shipping_policy || '',
      returnPolicy: form?.return_policy || '',
      aiGeneratedMiddleSection: form?.ai_middle_section || '',
      athlete: form?.athlete_person || '',
      teamOrBand: form?.team_or_band || '',
      sportOrGenre: form?.sport_genre || '',
      authenticator: form?.authenticator || '',
      certNumber: form?.cert_number || '',
      inscription: form?.inscription || '',
      size: form?.size || '',
      isWearable: Boolean(form?.is_wearable),
      isCustomJersey: Boolean(form?.is_custom_jersey),
      isPickguardSignedGuitar: Boolean(form?.is_pickguard_guitar),
      price: resolvedListingPrice.price ?? undefined,
      targetNet: form?.target_net ? roundTargetNet(form.target_net) : undefined,
      deliveryMode: fbDeliveryMode,
      pickupLocation: fbPickupArea,
      localPrice: fbCustomLocalPrice !== '' && Number(fbCustomLocalPrice) > 0 ? Number(fbCustomLocalPrice) : undefined
    };
  }, [
    item, form, parsedSpecs, parsedCompatibility, effectiveDescription,
    resolvedListingPrice.price, fbDeliveryMode, fbPickupArea, fbCustomLocalPrice
  ]);

  const generated = useMemo(() => {
    if (!item) return {};
    // Never leak private internal notes into buyer-facing channel copy
    const publicItem = { ...item, notes: '' };
    return {
      ebay: generateEbayCopy(publicItem, generationOptions),
      facebook: generateFacebookCopy(publicItem, generationOptions),
      whatnot: generateWhatnotCopy(publicItem, generationOptions),
      mercari: generateMercariCopy(publicItem, generationOptions),
      reverb: generateReverbCopy(publicItem, generationOptions)
    };
  }, [item, generationOptions]);

  const mergeAiOverride = (key, fallbackObj) => {
    const base = fallbackObj || {};
    const aiOverride = aiPlatformPayloads[key];
    if (!aiOverride || !aiOverride.payload) return base;
    const p = aiOverride.payload;
    return {
      ...base,
      title: p.title || base.title,
      price: p.pricing_guidance?.suggested_list_price ? `$${p.pricing_guidance.suggested_list_price}` : base.price,
      htmlBody: p.description_html || base.htmlBody,
      insertHtml: p.insert_html || base.insertHtml,
      textBody: p.description_plain_text || base.textBody,
      notes: p.description_plain_text || base.notes,
      description: p.description_plain_text || base.description,
      hashtags: Array.isArray(p.hashtags) ? p.hashtags.join(' ') : base.hashtags,
      payload: p,
      validation: aiOverride.validation || base.validation,
      isAiOptimized: true
    };
  };

  const baseEbay = mergeAiOverride('ebay', generated.ebay);
  const curEbay = customEbayTitle.trim() ? { ...baseEbay, title: customEbayTitle.trim() } : baseEbay;
  const baseFacebook = mergeAiOverride('facebook', generated.facebook);
  const curFacebook = customChannelTitles.facebook.trim() ? { ...baseFacebook, title: customChannelTitles.facebook.trim() } : baseFacebook;
  const baseWhatnot = mergeAiOverride('whatnot', generated.whatnot);
  const curWhatnot = customChannelTitles.whatnot.trim() ? { ...baseWhatnot, title: customChannelTitles.whatnot.trim() } : baseWhatnot;
  const baseMercari = mergeAiOverride('mercari', generated.mercari);
  const curMercari = customChannelTitles.mercari.trim() ? { ...baseMercari, title: customChannelTitles.mercari.trim() } : baseMercari;
  const baseReverb = mergeAiOverride('reverb', generated.reverb);
  const curReverb = customChannelTitles.reverb.trim() ? { ...baseReverb, title: customChannelTitles.reverb.trim() } : baseReverb;

  const platformMap = {
    ebay: curEbay,
    facebook: curFacebook,
    mercari: curMercari,
    whatnot: curWhatnot,
    reverb: curReverb
  };
  const activePlatformData = platformMap[platform] || curEbay;
  const activePlatformRules = getPlatformRules(platform);
  const activeValidation = activePlatformData.validation || { passed: true, checks: [], errors: [], warnings: [] };
  const activeTitleUtf16 = computeUtf16Length(activePlatformData.title || '');

  // Keep EditItemModal's latestEbayHtmlRef synced for Save to Outpost
  useEffect(() => {
    if (onLatestEbayHtml && curEbay?.htmlBody) {
      onLatestEbayHtml(curEbay.htmlBody);
    }
  }, [curEbay?.htmlBody, onLatestEbayHtml]);

  const publishAction = getEbayPublishAction({
    ebay_listing_id: form?.ebay_listing_id || item?.ebay_listing_id,
    listing_status: form?.listing_status || item?.listing_status,
    status: form?.status || item?.status
  });
  const isRelistEligible = !isSold && publishAction.mode === 'republish';

  // Active eBay listing browser filtering/matching
  const { filteredListings, hasSearchQuery, suggestedMatch } = useMemo(() => {
    const rawQ = (ebaySearch || '').trim();
    const itemSku = normalizeText(form?.sku || item?.sku || '');
    const athlete = normalizeText(item?.athlete_person || '');
    const itemName = normalizeText(item?.item_name || '');

    let bestSuggestion = null;
    if (ebayListings.length > 0) {
      const athleteTokens = athlete.split(' ').filter(t => t.length > 2);
      const nameTokens = itemName.split(' ').filter(t => t.length > 3 && !['signed', 'autographed', 'auto', 'jersey', 'card', 'photo', 'ball', 'bat', 'helmet', 'framed'].includes(t));
      let maxScore = 0;
      ebayListings.forEach(l => {
        const lTitle = normalizeText(l.title);
        const lSku = normalizeText(l.sku);
        let s = 0;
        if (itemSku && lSku && itemSku === lSku) s += 500;
        if (athlete && lTitle.includes(athlete)) s += 300;
        else if (athleteTokens.length > 0) {
          const matched = athleteTokens.filter(tok => lTitle.includes(tok));
          if (matched.length === athleteTokens.length) s += 250;
          else if (matched.length > 0) s += matched.length * 60;
        }
        if (nameTokens.length > 0) {
          s += nameTokens.filter(tok => lTitle.includes(tok)).length * 20;
        }
        if (s > maxScore) { maxScore = s; bestSuggestion = l; }
      });
      if (maxScore < 100) bestSuggestion = null;
    }

    if (!rawQ) {
      return { filteredListings: ebayListings, hasSearchQuery: false, suggestedMatch: bestSuggestion };
    }
    const detectedId = extractEbayId(rawQ);
    const normalizedQ = normalizeText(rawQ);
    const searchTokens = normalizedQ.split(' ').filter(Boolean);
    const matches = ebayListings.map(listing => {
      const listingTitle = normalizeText(listing.title);
      const listingSku = normalizeText(listing.sku);
      const listingId = String(listing.listing_id || '').trim();
      let score = 0;
      if (detectedId && listingId === detectedId) score += 500;
      else if (listingId.includes(rawQ)) score += 300;
      if (itemSku && listingSku === itemSku) score += 400;
      else if (listingSku && (listingSku.includes(normalizedQ) || normalizedQ.includes(listingSku))) score += 200;
      if (listingTitle.includes(normalizedQ)) score += 150;
      if (searchTokens.length > 0) {
        const hit = searchTokens.filter(t => listingTitle.includes(t)).length;
        if (hit === searchTokens.length) score += 100;
        else if (hit > 0) score += (hit / searchTokens.length) * 60;
      }
      return { listing, score };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).map(x => x.listing);

    return { filteredListings: matches, hasSearchQuery: true, suggestedMatch: null };
  }, [ebayListings, ebaySearch, form?.sku, item]);

  // Early returns AFTER all hooks
  if (isSold) {
    return (
      <EditTabFinancials
        section="listing"
        form={form}
        updateField={updateField}
        item={item}
        liveFees={liveFees}
        livePricing={livePricingProp}
        compsDraft={compsDraft}
        updateCompDraft={updateCompDraft}
        handleSaveComps={handleSaveComps}
        sale={sale}
        reconciliation={reconciliation}
        allPlatforms={allPlatforms}
        onPlatformChange={onPlatformChange}
        handleSyncWithEbay={handleSyncWithEbay}
        syncingEbay={syncingEbay}
        ebayListings={ebayListings}
        loadingEbayListings={loadingEbayListings}
        ebaySearch={ebaySearch}
        setEbaySearch={setEbaySearch}
        fetchActiveListings={fetchActiveListings}
        handlePairEbayListing={handlePairEbayListing}
        onBundleUpdated={onBundleUpdated}
        activeFixGuide={activeFixGuide}
        onDismissFixGuide={onDismissFixGuide}
        onBackToReadiness={onBackToReadiness}
        onSwitchTab={onSwitchTab}
      />
    );
  }

  if (item?.bundle_parent) {
    const lead = item.bundle_parent;
    return (
      <div className="space-y-4">
        <div className="p-4 rounded-2xl bg-slate-900/80 border border-cyan-500/30 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <span className="text-xs font-bold text-cyan-300 uppercase tracking-wider">Sold together with lead listing</span>
            {lead.ebay_listing_id && (
              <a
                href={`https://www.ebay.com/itm/${lead.ebay_listing_id}`}
                target="_blank"
                rel="noreferrer"
                className="text-[11px] font-mono text-emerald-300 underline"
              >
                eBay #{lead.ebay_listing_id}
              </a>
            )}
          </div>
          <p className="text-sm text-slate-100 font-semibold">{lead.item_name}</p>
          <p className="text-[11px] text-slate-400">
            This item is part of the bundle above. Price, fees, and eBay connection are managed on the lead item. Status follows the lead ({lead.status}).
          </p>
        </div>
        <BundleTieCard item={item} onBundleUpdated={onBundleUpdated} />
      </div>
    );
  }

  const scrollToSection = (sectionId) => {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(sectionId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const copyToClipboard = (text, fieldName, noticeText = '') => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedField(fieldName);
    if (noticeText) setFbCopyNotice(noticeText);
    setTimeout(() => setCopiedField(''), 2000);
  };

  const setChannelTitle = (channel, value) => {
    if (channel === 'ebay') {
      updateField('ebay_title', value);
      return;
    }
    const nextMeta = { ...(channelMeta || {}) };
    const clean = String(value || '');
    if (clean.trim()) {
      nextMeta[channel] = { ...(nextMeta[channel] || {}), custom_title: clean };
    } else if (nextMeta[channel]) {
      const copy = { ...nextMeta[channel] };
      delete copy.custom_title;
      if (Object.keys(copy).length > 0) nextMeta[channel] = copy;
      else delete nextMeta[channel];
    }
    updateField('channel_meta', nextMeta);
  };

  // AI Panel handlers
  const handleOpenAiWithScope = (scopeId) => {
    const safeScope = isValidAiScope(scopeId) ? scopeId : AI_SCOPE_IDS.DESCRIPTION_ONLY;
    setAiScope(safeScope);
    setAiPanelOpen(true);
    setAiError('');
    setAiAppliedNotice('');
    setAiPendingProposal(prev => (prev && prev.scope === safeScope ? prev : null));
  };

  const handleRunScopedAi = async () => {
    if (!item) return;
    const targetScope = isValidAiScope(aiScope) ? aiScope : AI_SCOPE_IDS.DESCRIPTION_ONLY;
    const reqId = ++aiRequestIdRef.current;
    setAiRunning(true);
    setAiError('');
    setAiAppliedNotice('');
    setAiPickedTitles({});
    try {
      const res = await generateScopedAiListingApi({
        title: form?.item_name || item.item_name || '',
        brand: form?.brand || '',
        model: form?.model || '',
        productType: form?.category || '',
        itemSubtype: form?.item_subtype || '',
        itemType: form?.item_type || item.item_type || '',
        color: form?.color || '',
        condition: form?.item_condition || '',
        conditionHeader: form?.condition_header || '',
        conditionSubheader: form?.condition_subheader || form?.condition_notes || '',
        authType: form?.auth_type || '',
        authenticator: form?.authenticator || '',
        certNumber: form?.cert_number || '',
        athletePerson: form?.athlete_person || '',
        athlete: form?.athlete_person || '',
        teamOrBand: form?.team_or_band || '',
        sportOrGenre: form?.sport_genre || '',
        inscription: form?.inscription || '',
        size: form?.size || '',
        isWearable: Boolean(form?.is_wearable),
        isCustomJersey: Boolean(form?.is_custom_jersey),
        isPickguardSignedGuitar: Boolean(form?.is_pickguard_guitar),
        includedInSale: form?.included_in_sale || '',
        notes: stripInternalTrackingNotes(effectiveDescription),
        specs: parsedSpecs,
        features: form?.features || '',
        scope: targetScope,
        platform,
        current_list_price: resolvedListingPrice.price ?? item.current_list_price,
        min_sell_price: breakEvenFloor || item.min_sell_price,
        suggested_list_price: singleSuggested.price || item.suggested_list_price
      });
      if (reqId !== aiRequestIdRef.current) return;
      if (!res || res.success === false || !res.proposed) {
        throw new Error(res?.error || 'Failed to generate AI listing updates.');
      }
      const activeBaseline = generated[platform] || {};
      const activeCurrentTitle = platform === 'ebay'
        ? (customEbayTitle.trim() || activeBaseline.title || form?.item_name || '')
        : (customChannelTitles[platform]?.trim() || activeBaseline.title || '');
      const diffs = buildScopeDiffEntries(targetScope, {
        condition_subheader: form?.condition_subheader || form?.condition_notes || '',
        features: form?.features || '',
        description: effectiveDescription,
        specs: form?.specs || '',
        compatibility: form?.compatibility || '',
        channel_title: activeCurrentTitle,
        relist_title: aiPlatformPayloads[platform]?.payload?.relist_title || activeBaseline.payload?.relist_title || '',
        description_html: aiPlatformPayloads[platform]?.payload?.description_html || activeBaseline.htmlBody || '',
        description_plain_text: aiPlatformPayloads[platform]?.payload?.description_plain_text || activeBaseline.textBody || '',
        hashtags: aiPlatformPayloads[platform]?.payload?.hashtags || activeBaseline.payload?.hashtags || [],
        product_tags: aiPlatformPayloads[platform]?.payload?.product_tags || activeBaseline.payload?.product_tags || []
      }, res.proposed, { platform });

      setAiPendingProposal({
        scope: targetScope,
        platform: res.platform || platform,
        allowed_fields: res.allowed_fields || [],
        proposed: { ...res.proposed, validation: res.validation, rules_version: res.rules_version },
        diffs,
        ignored_out_of_scope_fields: Array.isArray(res.ignored_out_of_scope_fields) ? res.ignored_out_of_scope_fields : [],
        clamped_fields: Array.isArray(res.clamped_fields) ? res.clamped_fields : [],
        title_token_diff: res.title_token_diff || null,
        semantic_warnings: Array.isArray(res.semantic_warnings) ? res.semantic_warnings : [],
        quarantined_fields: Array.isArray(res.quarantined_fields) ? res.quarantined_fields : [],
        guard_notes: Array.isArray(res.guard_notes) ? res.guard_notes : [],
        title_kept: Boolean(res.title_kept),
        correlation_id: res.correlation_id || '',
        specs_notices: Array.isArray(res.specs_notices) ? res.specs_notices : [],
        model_output_hash: res.model_output_hash || ''
      });
    } catch (err) {
      if (reqId !== aiRequestIdRef.current) return;
      const cleanedMsg = String(err?.message || '')
        .replace(/\(\s*HTTP\s*\d{3}\s*\)/gi, '')
        .replace(/\bHTTP\s*\d{3}:?\s*/gi, '')
        .replace(/\b(?:TITLE_VERIFIED_TOKEN_MISSING|TITLE_INVENTED_SIZE|TITLE_GENERIC_COA_FORBIDDEN|SEALED_CLAIM_WITHOUT_EVIDENCE|AUTH_TIER_IMMUTABLE)\b:?\s*/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      setAiError(cleanedMsg || 'Could not generate AI listing updates. Your current listing was kept unchanged.');
    } finally {
      if (reqId === aiRequestIdRef.current) setAiRunning(false);
    }
  };

  const handleApplyAiProposal = () => {
    if (!aiPendingProposal) return;
    const { scope: propScope, platform: propPlatform, proposed: propData } = aiPendingProposal;
    const nextState = applyScopedProposalToState(propScope, {
      conditionSubheader: form?.condition_subheader || form?.condition_notes || '',
      features: form?.features || '',
      description: effectiveDescription,
      specs: form?.specs || '',
      compatibility: form?.compatibility || '',
      aiGeneratedMiddleSection: form?.ai_middle_section || '',
      aiPlatformPayloads,
      customEbayTitle,
      customChannelTitles
    }, propData, { platform: propPlatform || platform });

    const patch = {};
    if (nextState.conditionSubheader !== (form?.condition_subheader || form?.condition_notes || '')) {
      patch.condition_subheader = nextState.conditionSubheader;
      patch.condition_notes = nextState.conditionSubheader;
    }
    if (nextState.features !== (form?.features || '')) patch.features = nextState.features;
    if (nextState.specs !== (form?.specs || '')) patch.specs = nextState.specs;
    if (nextState.compatibility !== (form?.compatibility || '')) patch.compatibility = nextState.compatibility;
    if (nextState.aiGeneratedMiddleSection !== (form?.ai_middle_section || '')) {
      patch.ai_middle_section = nextState.aiGeneratedMiddleSection;
    }
    if (nextState.customEbayTitle !== customEbayTitle) patch.ebay_title = nextState.customEbayTitle;
    if (nextState.customChannelTitles !== customChannelTitles) {
      const nextMeta = { ...(channelMeta || {}) };
      for (const ch of ['facebook', 'mercari', 'whatnot', 'reverb']) {
        const val = String(nextState.customChannelTitles[ch] || '').trim();
        if (val) nextMeta[ch] = { ...(nextMeta[ch] || {}), custom_title: val };
      }
      patch.channel_meta = nextMeta;
    }
    if (Object.keys(patch).length > 0 && onApplyFields) {
      onApplyFields(patch);
    }
    if (nextState.aiPlatformPayloads !== aiPlatformPayloads) {
      setAiPlatformPayloads(nextState.aiPlatformPayloads);
    }
    setAiPendingProposal(null);
    setAiError('');
    setAiAppliedNotice(`Applied AI ${AI_SCOPES[propScope]?.label || propScope} changes to draft. Click Save to Outpost to persist.`);
  };

  const handlePickChannelTitle = (channel, chosenTitle) => {
    const nextState = applyChannelTitlePick({ customEbayTitle, customChannelTitles }, channel, chosenTitle);
    if (channel === 'ebay') {
      updateField('ebay_title', nextState.customEbayTitle);
    } else {
      setChannelTitle(channel, nextState.customChannelTitles[channel]);
    }
    setAiPickedTitles(prev => ({ ...prev, [channel]: chosenTitle }));
  };

  // eBay category & aspects handlers
  const handleSuggestCategory = async (queryText = '') => {
    const q = String(queryText || form?.item_name || '').trim();
    if (!q) return;
    setLoadingCategorySuggest(true);
    setCategorySuggestions([]);
    try {
      const res = await fetchEbayTaxonomySuggest(q);
      setCategorySuggestions(Array.isArray(res?.suggestions) ? res.suggestions.slice(0, 8) : []);
    } catch (_) {
      setCategorySuggestions([]);
    } finally {
      setLoadingCategorySuggest(false);
    }
  };

  const handleChangeCategory = (catId, catPath = '') => {
    const cleanId = String(catId || '').trim();
    const resolvedPath = resolveCategoryPathForId(cleanId, {
      categoryPath: catPath,
      currentCategoryId: ebayCategoryId,
      currentCategoryPath: ebayCategoryPath,
      suggestions: categorySuggestions
    });
    if (onApplyFields) {
      onApplyFields({ category_id: cleanId, category_path: resolvedPath });
    } else {
      updateField('category_id', cleanId);
      updateField('category_path', resolvedPath);
    }
  };

  const handleChangeAspect = (name, rawValue) => {
    const rawClean = cleanAspectKeyDisplay(name);
    if (!rawClean) return;
    const def = effectiveAspectDefs.find(d => d.name === rawClean || cleanAspectKeyDisplay(d.name).toLowerCase() === rawClean.toLowerCase()) || null;
    const cleanName = def?.name || rawClean;
    const coerced = def ? coerceAspectValue(def, rawValue) : rawValue;
    const empty = Array.isArray(coerced)
      ? coerced.length === 0
      : !String(coerced == null ? '' : coerced).trim();
    aspectTouchedRef.current.add(cleanName);
    if (empty) aspectClearedRef.current.add(cleanName);
    else aspectClearedRef.current.delete(cleanName);
    const nextAspects = dedupeAspectMapKeys(aspectValues);
    for (const existingKey of Object.keys(nextAspects)) {
      if (cleanAspectKeyDisplay(existingKey).toLowerCase() === cleanName.toLowerCase()) {
        delete nextAspects[existingKey];
      }
    }
    if (!empty) nextAspects[cleanName] = coerced;
    const normalized = normalizeAspectsForPayload(
      effectiveAspectDefs.length > 0 ? sanitizeAspectValues(effectiveAspectDefs, nextAspects) : nextAspects,
      effectiveAspectDefs.filter(d => d.required).map(d => d.name)
    );
    if (onApplyFields) {
      onApplyFields({
        ebay_aspects: normalized.ebay_aspects || (Object.keys(nextAspects).length > 0 ? nextAspects : null),
        ebay_aspects_cleared: Array.from(aspectClearedRef.current)
      });
    } else {
      updateField('ebay_aspects', normalized.ebay_aspects || (Object.keys(nextAspects).length > 0 ? nextAspects : null));
    }
  };

  const handleApplySuggestedPrice = () => {
    if (singleSuggested.price <= 0 || suggestedApplyGuard.blocked) return;
    if (singleSuggested.source === 'comps' && handleSaveComps) {
      handleSaveComps(true);
    } else {
      updateField('current_list_price', singleSuggested.price.toFixed(2));
    }
    setAppliedSuggested(true);
    setTimeout(() => setAppliedSuggested(false), 3000);
  };

  // Cross-channel sync bar handlers
  const handleUpsertChannelStatus = async ({ platformKey, platformName, externalListingId, listingUrl, status, metaPatch }) => {
    if (!item?.id) return;
    const res = await upsertItemPlatformListing(item.id, {
      platform_name: platformName,
      external_listing_id: externalListingId,
      listing_url: listingUrl,
      status
    });
    const nextListings = Array.isArray(res?.listings) ? res.listings : [];
    if (setPlatformListings) setPlatformListings(nextListings);
    const nextMeta = { ...(channelMeta || {}), [platformKey]: { ...(channelMeta?.[platformKey] || {}), ...(metaPatch || {}) } };
    updateField('channel_meta', nextMeta);
    try {
      let existingAttrs = {};
      if (item.attributes) {
        existingAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      }
      await updateItem(item.id, { attributes: { ...existingAttrs, channel_meta: nextMeta } });
    } catch (_) {}
  };

  const handleDeleteChannelStatus = async ({ platformKey, platformName }) => {
    if (!item?.id) return;
    const res = await deleteItemPlatformListing(item.id, platformName);
    const nextListings = Array.isArray(res?.listings) ? res.listings : [];
    if (setPlatformListings) setPlatformListings(nextListings);
    const nextMeta = { ...(channelMeta || {}) };
    delete nextMeta[platformKey];
    updateField('channel_meta', nextMeta);
  };

  // Migrate / Relist handlers
  const handlePreviewRelist = async () => {
    if (!item?.id) return;
    setRelistPreviewLoading(true);
    setRelistMsg(null);
    try {
      setRelistPreview(await previewRelistEbayItem(item.id));
    } catch (e) {
      setRelistMsg({ type: 'error', text: e?.message || 'Failed to preview eBay relist.' });
    } finally {
      setRelistPreviewLoading(false);
    }
  };

  const handleExecuteRelist = async () => {
    if (!item?.id || !relistPreview?.preview_token) return;
    setRelistExecuting(true);
    setRelistMsg(null);
    try {
      const res = await executeRelistEbayItem(item.id, relistPreview.preview_token, `ui_relist_${item.id}_${Date.now()}`);
      if (res?.ebay_listing_id) updateField('ebay_listing_id', res.ebay_listing_id);
      updateField('status', 'Listed');
      updateField('listing_status', 'Active');
      setRelistPreview(null);
      setRelistMsg({ type: 'success', text: `Relisted on eBay as #${res?.ebay_listing_id}.` });
    } catch (e) {
      setRelistMsg({ type: 'error', text: e?.message || 'Relist failed.' });
    } finally {
      setRelistExecuting(false);
    }
  };

  const handlePreviewMigration = async () => {
    if (!item?.id) return;
    setMigratePreviewLoading(true);
    setMigrateMsg(null);
    try {
      setMigratePreview(await previewMigrateEbayListing(item.id));
    } catch (e) {
      setMigrateMsg({ type: 'error', text: e?.message || 'Failed to preview listing migration.' });
    } finally {
      setMigratePreviewLoading(false);
    }
  };

  const handleConfirmMigration = async () => {
    if (!item?.id || !migratePreview?.preview_token) return;
    setMigrateExecuting(true);
    setMigrateMsg(null);
    try {
      const res = await executeMigrateEbayListing(item.id, migratePreview.preview_token);
      if (res?.ebay_offer_id) updateField('ebay_offer_id', res.ebay_offer_id);
      if (res?.ebay_inventory_sku) updateField('ebay_inventory_sku', res.ebay_inventory_sku);
      setMigratePreview(null);
      setMigrateMsg({ type: 'success', text: res?.message || `Migrated listing #${form.ebay_listing_id} to Inventory API.` });
    } catch (e) {
      setMigrateMsg({ type: 'error', text: e?.message || 'Migration failed.' });
    } finally {
      setMigrateExecuting(false);
    }
  };

  // Single Push / Publish handler (ALWAYS previews via SyncDiffModal on live items)
  const missingAspectNames = findMissingRequiredAspects(effectiveAspectDefs, aspectValues);
  const hasPolicyOptions = policyOptions.length > 0;
  const currentInventoryCondition = matchedPolicyOption
    ? matchedPolicyOption.inventory_condition
    : resolveInventoryConditionEnum(null, form?.item_condition || '');
  const currentConditionId = matchedPolicyOption && /^\d+$/.test(String(matchedPolicyOption.condition_id || ''))
    ? String(matchedPolicyOption.condition_id)
    : null;
  const isConditionAllowed = !hasPolicyOptions || effectiveCategoryConditions?.fallback === true || Boolean(matchedPolicyOption);
  const allowedPolicyLabels = policyOptions.map(o => o.label);
  const suggestedPolicyLabel = hasPolicyOptions ? pickAllowedConditionLabel(effectiveCategoryConditions, form?.item_condition || '') : '';
  const requiredDescriptorIds = conditionDescriptorDefs
    .filter(d => d.required === true)
    .map(d => String(d.condition_descriptor_id || '').trim())
    .filter(Boolean);

  const resolveCombinedPushAspects = (targetItem = item) => {
    let targetAttrs = {};
    if (targetItem?.attributes) {
      try {
        targetAttrs = typeof targetItem.attributes === 'string' ? JSON.parse(targetItem.attributes) : targetItem.attributes;
      } catch (_) {}
    }
    const storedAspects = resolveOutpostComparableAspects(targetItem, targetAttrs);
    const formAspects = effectiveAspectDefs.length > 0 ? sanitizeAspectValues(effectiveAspectDefs, aspectValues) : {};
    const combined = buildPushAspectsPatch(storedAspects, formAspects, aspectTouchedRef.current);
    return Object.keys(combined).length > 0 ? combined : undefined;
  };

  const executePublishNewToEbay = async ({ forceNew = false, confirmDuplicateListingId = '' } = {}) => {
    setPublishingEbay(true);
    setPublishResult(null);
    try {
      const res = await createEbayListingApi({
        item_id: item.id,
        title: curEbay.title || form?.item_name || item.item_name,
        description_html: curEbay.htmlBody,
        price: resolvedListingPrice.price || item.suggested_list_price || item.min_sell_price,
        category_id: ebayCategoryId || undefined,
        condition: form?.item_condition || undefined,
        condition_id: currentConditionId,
        condition_enum: currentInventoryCondition,
        condition_description: String(form?.condition_subheader || form?.condition_notes || form?.condition_header || '').trim() || undefined,
        condition_policy_allowed: hasPolicyOptions ? effectiveCategoryConditions.allowed_inventory_conditions : undefined,
        condition_descriptors: conditionDescriptorDefs.length > 0 ? form?.condition_descriptors : undefined,
        condition_descriptor_required_ids: requiredDescriptorIds,
        aspects: effectiveAspectDefs.length > 0 ? sanitizeAspectValues(effectiveAspectDefs, aspectValues) : undefined,
        required_aspects: effectiveAspectDefs.filter(d => d.required).map(d => d.name),
        use_ai: Boolean(form?.ai_middle_section),
        shipping_cost: Number(form?.buyer_shipping_cost || 0),
        free_shipping: Number(form?.buyer_shipping_cost || 0) === 0,
        ...(forceNew ? { force_new: true, confirm_duplicate_listing_id: confirmDuplicateListingId } : {})
      });
      if (res?.success) {
        setPublishResult({
          success: true,
          listing_id: res.listing_id,
          ebay_url: res.ebay_url,
          warning: res.warning
        });
        if (onListingCreated) {
          onListingCreated(res.item || { ...item, ebay_listing_id: res.listing_id, status: 'Listed' });
        }
      } else {
        setPublishResult({ success: false, error: res?.error || 'Failed to publish listing to eBay' });
      }
    } catch (err) {
      setPublishResult({ success: false, error: err?.message || 'Error communicating with eBay API' });
    } finally {
      setPublishingEbay(false);
    }
  };

  const handleSinglePushAction = async () => {
    if (!item?.id) return;
    if (form?.specs && String(form.specs).trim()) {
      const specsCheck = validateSpecsAgainstCanonical(form.specs, {
        cert_number: form.cert_number || '',
        team_or_band: form.team_or_band || '',
        athlete_person: form.athlete_person || '',
        brand: cleanBrandValue(form.brand || ''),
        item_condition: form.item_condition || ''
      });
      if (!specsCheck.ok) {
        setPublishResult({
          success: false,
          error: `Specs conflict with verified record: ${specsCheck.conflicts.map(c => c.message).join(' ')}`
        });
        return;
      }
    }
    if (publishAction.mode === 'republish') {
      setRepublishConfirmOpen(true);
      return;
    }
    if (publishAction.mode === 'push') {
      if (onRequestPushPreview) {
        const sanitizedHtml = sanitizeListingHtml(curEbay.htmlBody || '');
        const aspectsObj = resolveCombinedPushAspects(item);
        const nextCondDesc = String(form?.condition_subheader || form?.condition_notes || '').trim();
        await onRequestPushPreview({
          title: curEbay.title || form?.item_name || item.item_name,
          description: sanitizedHtml,
          ...(nextCondDesc ? { condition_description: nextCondDesc } : {}),
          ...(aspectsObj ? { aspects: aspectsObj } : {}),
          ...(resolvedListingPrice.price != null ? { current_list_price: resolvedListingPrice.price } : {})
        });
      }
      return;
    }
    if (hasPolicyOptions && !isConditionAllowed) {
      setPublishResult({
        success: false,
        error: `Condition "${form?.item_condition}" is not allowed for eBay category ${ebayCategoryId}. Allowed: ${allowedPolicyLabels.join(', ')}.`
      });
      return;
    }
    if (effectiveAspectDefs.length > 0 && missingAspectNames.length > 0) {
      setPublishResult({
        success: false,
        error: `Missing required eBay item specifics: ${missingAspectNames.join(', ')}.`
      });
      return;
    }
    await executePublishNewToEbay();
  };

  const executePair = async (listingOrId) => {
    if (handlePairEbayListing) {
      await handlePairEbayListing(listingOrId);
    }
    setShowChangePicker(false);
  };

  const isAnchorActive = (id) => activeFixGuide?.anchorId === id;
  const anchorRing = (id) => isAnchorActive(id) ? 'ring-2 ring-amber-400/90 border-amber-400/80 shadow-lg shadow-amber-500/15 transition-all' : '';

  const pushButtonLabel = publishAction.mode === 'push'
    ? 'Push to eBay'
    : (publishAction.mode === 'republish' ? 'Republish to eBay' : 'Publish to eBay');

  const pushButtonExplanation = publishAction.mode === 'push'
    ? `Opens a side-by-side sync preview for eBay listing #${form.ebay_listing_id}. Nothing changes on eBay until you confirm.`
    : (publishAction.mode === 'republish'
      ? `Previous listing #${form.ebay_listing_id} ended. Opens a confirmation dialog before creating a new eBay listing.`
      : 'Creates a new live eBay listing from this draft after required category and policy checks pass.');

  return (
    <div className="space-y-5" data-testid="merged-listing-tab">
      {/* Compact Jump Strip (all 3 sections rendered on one single tab) */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950/80 border border-slate-800">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => scrollToSection('listing-section-copy')}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 cursor-pointer"
          >
            1. Copy
          </button>
          <button
            type="button"
            onClick={() => scrollToSection('listing-section-price')}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer"
          >
            2. Price
          </button>
          <button
            type="button"
            onClick={() => scrollToSection('listing-section-channels')}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 cursor-pointer"
          >
            3. Channels &amp; Push
          </button>
        </div>
        <span className="text-[11px] text-slate-400">
          One listing surface: edit Copy, Price, and Channels here. Use Save to Outpost in the footer to persist.
        </span>
      </div>

      {/* ================================================================= */}
      {/* SECTION 1: COPY                                                   */}
      {/* ================================================================= */}
      <section
        id="listing-section-copy"
        data-testid="listing-section-copy"
        className="p-4 rounded-2xl bg-slate-900/85 border border-slate-800 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-xs font-bold uppercase tracking-wider text-amber-300">
                1. Copy
              </h3>
              <p className="text-[11px] text-slate-400">
                Channel titles, buyer-facing description, item specifics, and AI copy regeneration.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setAiPanelOpen(prev => !prev)}
            aria-expanded={aiPanelOpen}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer whitespace-nowrap ${
              aiPanelOpen
                ? 'bg-amber-400 text-slate-950 border-amber-300 shadow-md shadow-amber-500/20'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/40 hover:bg-amber-500/25'
            }`}
          >
            {aiRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>Regenerate with AI</span>
          </button>
        </div>

        {/* Verified Record Summary (read-only; edit on Details tab so no field is editable twice) */}
        <div className="px-3 py-2 rounded-xl bg-slate-950/70 border border-slate-800/90 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300 min-w-0">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Verified Record:</span>
            <span>Title: <strong className="text-slate-100">{form?.item_name || item?.item_name || '--'}</strong></span>
            {form?.brand && <span>Brand: <strong className="text-slate-200">{form.brand}</strong></span>}
            {form?.category && <span>Category: <strong className="text-slate-200">{form.category}</strong></span>}
            {form?.item_condition && <span>Condition: <strong className="text-slate-200">{form.item_condition}</strong></span>}
            {form?.authenticator && (
              <span>Auth: <strong className="text-emerald-300">{form.authenticator}{form.cert_number ? ` #${form.cert_number}` : ''}</strong></span>
            )}
          </div>
          {onSwitchTab && (
            <button
              type="button"
              onClick={() => onSwitchTab('details')}
              className="text-[11px] font-bold text-amber-300 hover:text-amber-200 underline shrink-0 cursor-pointer"
            >
              Edit on Details
            </button>
          )}
        </div>

        {/* Read-only Photo Preview & Jump Link (single photo manager lives on Details tab) */}
        {(() => {
          const rawPreviewUrl = form?.image_url || item?.image_url || (Array.isArray(form?.image_urls) ? form.image_urls[0] : '') || '';
          const previewUrl = rawPreviewUrl && /^http:\/\//i.test(rawPreviewUrl) ? rawPreviewUrl.replace(/^http:\/\//i, 'https://') : rawPreviewUrl;
          const localCount = Array.isArray(form?.image_urls) && form.image_urls.length > 0
            ? form.image_urls.filter(Boolean).length
            : (previewUrl ? 1 : 0);
          const parityMap = {
            matched: 'Matched eBay',
            cover_mismatch: 'Cover Mismatch',
            count_mismatch: 'Count Mismatch',
            set_mismatch: 'Set Mismatch',
            outpost_primary_only: 'Primary Only Locally',
            unknown: 'No eBay Baseline'
          };
          const parityKey = photoSyncStatus?.parity_status || '';
          const parityLabel = parityKey ? (parityMap[parityKey] || 'No eBay Baseline') : '';
          return (
            <div
              data-testid="listing-photo-preview-readonly"
              className="px-3 py-2 rounded-xl bg-slate-950/70 border border-slate-800/90 flex flex-wrap items-center justify-between gap-2 text-[11px]"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-slate-900 border border-slate-700 overflow-hidden flex items-center justify-center shrink-0">
                  {previewUrl ? (
                    <img src={previewUrl} alt="Primary item preview" className="w-full h-full object-cover" />
                  ) : (
                    <ImageIcon className="w-4 h-4 text-slate-500" />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Photos (read-only):</span>
                  <span className="font-semibold text-slate-200">{localCount} {localCount === 1 ? 'photo' : 'photos'}</span>
                  {parityLabel && (
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      parityKey === 'matched'
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-slate-800 text-slate-300 border-slate-700'
                    }`}>
                      {parityLabel}
                    </span>
                  )}
                </div>
              </div>
              {(onManagePhotos || onSwitchTab) && (
                <button
                  type="button"
                  data-testid="listing-jump-to-photo-manager"
                  onClick={() => (onManagePhotos ? onManagePhotos() : onSwitchTab('details'))}
                  className="text-[11px] font-bold text-amber-300 hover:text-amber-200 underline shrink-0 cursor-pointer"
                >
                  Manage Photos
                </button>
              )}
            </div>
          );
        })()}

        {aiAppliedNotice && (
          <div className="p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span className="flex-1 font-medium">{aiAppliedNotice}</span>
            <button
              type="button"
              onClick={() => setAiAppliedNotice('')}
              className="text-emerald-300/80 hover:text-white cursor-pointer"
              aria-label="Dismiss AI notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Single Inline AI Regeneration Panel */}
        <WorkspaceAiPanel
          isOpen={aiPanelOpen}
          onClose={() => setAiPanelOpen(false)}
          selectedScope={aiScope}
          onSelectScope={(s) => {
            if (!isValidAiScope(s)) return;
            setAiScope(s);
            setAiError('');
            setAiPendingProposal(prev => (prev && prev.scope === s ? prev : null));
            setAiPickedTitles({});
          }}
          activePlatform={platform}
          running={aiRunning}
          error={aiError}
          onDismissError={() => setAiError('')}
          onRun={handleRunScopedAi}
          pendingProposal={aiPendingProposal}
          currentChannelTitles={{
            ebay: curEbay.title || '',
            facebook: curFacebook.title || '',
            mercari: curMercari.title || '',
            whatnot: curWhatnot.title || '',
            reverb: curReverb.title || ''
          }}
          pickedChannelTitles={aiPickedTitles}
          onApplyProposal={handleApplyAiProposal}
          onDiscardProposal={() => {
            setAiPendingProposal(null);
            setAiPickedTitles({});
            setAiError('');
          }}
          onPickChannelTitle={handlePickChannelTitle}
        />

        {/* 5-Channel Switcher */}
        <div className="flex border-b border-slate-800 bg-slate-950/60 pt-1.5 gap-2 overflow-x-auto rounded-t-xl px-2">
          {SUPPORTED_PLATFORMS.map(tabId => {
            const ruleSpec = PLATFORM_RULES_REGISTRY[tabId];
            const tabData = platformMap[tabId] || {};
            const tabChars = computeUtf16Length(tabData.title || '');
            const tabPassed = tabData.validation ? tabData.validation.passed : true;
            const isSelected = platform === tabId;
            const canonicalPlat = TAB_TO_PLATFORM_NAME[tabId];
            const trackedRow = platformListings.find(
              r => String(r.platform_name || '').toLowerCase() === String(canonicalPlat || '').toLowerCase()
            );
            const trackedStatus = trackedRow?.status || (tabId === 'ebay' && form?.ebay_listing_id ? 'Listed' : '');
            return (
              <button
                key={tabId}
                type="button"
                onClick={() => setPlatform(tabId)}
                className={`px-3 py-2 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                  isSelected
                    ? 'border-amber-400 text-amber-300 bg-amber-500/10'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${tabPassed ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                <span>{ruleSpec.shortLabel}</span>
                <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums ${
                  tabChars > 80
                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                    : isSelected
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                      : 'bg-slate-900 text-slate-400 border border-slate-800'
                }`}>
                  {tabChars}/80
                </span>
                {trackedStatus && (
                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border bg-emerald-500/15 text-emerald-300 border-emerald-500/30">
                    {trackedStatus === 'Listed' ? 'LIVE' : trackedStatus.toUpperCase()}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Channel Validation & Quick AI Full Optimize / JSON */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950/60 border border-slate-800 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-amber-300">{activePlatformRules.name}</span>
            <span className="font-mono text-slate-300">Length: {activeTitleUtf16}/{activePlatformRules.titleMaxUtf16} chars</span>
            <span className={`px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 border ${
              activeValidation.passed
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
            }`}>
              {activeValidation.passed ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
              <span>{activeValidation.passed ? 'Gate Passed' : `${activeValidation.errors.length} Violation(s)`}</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleOpenAiWithScope(AI_SCOPE_IDS.FULL_OPTIMIZE)}
              className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
            >
              <Sparkles className="w-3 h-3" />
              <span>AI Full Optimize</span>
            </button>
            {activePlatformData.isAiOptimized && (
              <button
                type="button"
                onClick={() => setAiPlatformPayloads(prev => { const next = { ...prev }; delete next[platform]; return next; })}
                className="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>

        {/* eBay Channel Copy Body */}
        {platform === 'ebay' && (
          <div className="space-y-4">
            <EbayTitleBuilder
              item={item}
              options={generationOptions}
              activeTitle={curEbay.title}
              defaultTitle={baseEbay.title}
              customTitle={customEbayTitle}
              onChangeCustomTitle={(val) => setChannelTitle('ebay', val)}
              onCopyTitle={t => copyToClipboard(t, 'ebay_title')}
              copied={copiedField === 'ebay_title'}
              onOpenAiTitleSuggestions={() => handleOpenAiWithScope(AI_SCOPE_IDS.TITLE_SUGGESTIONS)}
            />

            {/* Buyer-Facing Description & Specs Drawer */}
            <div
              data-fix-anchor="fix-anchor-listing-specs"
              className={`rounded-xl bg-slate-950/60 border border-slate-800 p-3 space-y-3 ${anchorRing('fix-anchor-listing-specs')}`}
            >
              <GuidedFixBanner
                guide={activeFixGuide}
                anchorId="fix-anchor-listing-specs"
                onDismiss={onDismissFixGuide}
                onBackToReadiness={onBackToReadiness}
              />
              <button
                type="button"
                onClick={() => setShowCopyFields(v => !v)}
                className="w-full flex items-center justify-between text-xs font-bold text-slate-200 hover:text-white cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <span>Description, Condition Details, Specs &amp; Bullet Features</span>
                  <span className="text-[10px] font-mono text-slate-400">
                    ({String(form?.condition_subheader || form?.condition_notes || '').length}/{EBAY_FIELD_LIMITS.conditionDescription})
                  </span>
                </span>
                {showCopyFields ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>

              {showCopyFields && (
                <div className="space-y-3 pt-2 border-t border-slate-800/80">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-300 mb-1">Condition Header Banner</label>
                      <input
                        type="text"
                        data-fix-focus="true"
                        value={form?.condition_header || ''}
                        onChange={e => updateField('condition_header', e.target.value)}
                        className="input-field text-xs"
                        placeholder="e.g. AUTHENTIC HAND-SIGNED COLLECTIBLE"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1 gap-2 flex-wrap">
                        <span className="text-[11px] font-semibold text-slate-300">Condition Description (read-only)</span>
                        <div className="flex items-center gap-2">
                          <span className={`text-[10px] font-mono ${String(form?.condition_notes || form?.condition_subheader || '').length > EBAY_FIELD_LIMITS.conditionDescription ? 'text-rose-400 font-bold' : 'text-slate-400'}`}>
                            {String(form?.condition_notes || form?.condition_subheader || '').length}/{EBAY_FIELD_LIMITS.conditionDescription}
                          </span>
                          {onSwitchTab && (
                            <button
                              type="button"
                              onClick={() => onSwitchTab('details')}
                              className="text-[10px] font-bold text-amber-300 hover:text-amber-200 underline cursor-pointer"
                            >
                              Edit on Details
                            </button>
                          )}
                        </div>
                      </div>
                      <div
                        data-testid="listing-condition-notes-readonly"
                        className="px-3 py-2 rounded-lg bg-slate-900/70 border border-slate-800 text-xs text-slate-200 min-h-[34px] flex items-center"
                      >
                        {(form?.condition_notes || form?.condition_subheader)
                          ? (form?.condition_notes || form?.condition_subheader)
                          : <span className="text-slate-500">No condition notes set. Edit on the Details tab.</span>}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-300 mb-1">Key Bullet Features (1 per line)</label>
                      <textarea
                        rows={3}
                        value={form?.features || ''}
                        onChange={e => updateField('features', e.target.value)}
                        className="input-field text-xs font-mono"
                        placeholder="Hand-signed in silver paint pen"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-300 mb-1">Item Specifications (Key: Value)</label>
                      <textarea
                        rows={3}
                        value={form?.specs || ''}
                        onChange={e => updateField('specs', e.target.value)}
                        className="input-field text-xs font-mono"
                        placeholder="Color: Black"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-300 mb-1">Included in the Sale</label>
                      <input
                        type="text"
                        value={form?.included_in_sale || ''}
                        onChange={e => updateField('included_in_sale', e.target.value)}
                        className="input-field text-xs"
                        placeholder="Item pictured and certificate card"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-semibold text-slate-300 flex items-center gap-1">
                          <Calendar className="w-3 h-3 text-amber-400" />
                          Target Listing Window
                        </label>
                        <button
                          type="button"
                          onClick={() => updateField('best_listing_window', getSmartListingWindow(activeItemType, form?.category, form?.sport_genre, form?.item_name))}
                          className="text-[10px] font-bold text-amber-400 hover:text-amber-300 cursor-pointer"
                        >
                          Auto-fill
                        </button>
                      </div>
                      <input
                        type="text"
                        value={form?.best_listing_window || ''}
                        onChange={e => updateField('best_listing_window', e.target.value)}
                        className="input-field text-xs"
                        placeholder="e.g. MLB Season, Playoffs, Holiday"
                      />
                    </div>
                  </div>

                  {(isAutomotive || form?.compatibility) && (
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-300 mb-1">Vehicle / Fitment Compatibility</label>
                      <textarea
                        rows={2}
                        value={form?.compatibility || ''}
                        onChange={e => updateField('compatibility', e.target.value)}
                        className="input-field text-xs font-mono"
                      />
                    </div>
                  )}

                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => setShowPolicies(v => !v)}
                      className="text-[11px] font-semibold text-slate-400 hover:text-slate-200 flex items-center gap-1 cursor-pointer"
                    >
                      <span>{showPolicies ? 'Hide' : 'Edit'} Shipping &amp; Return Policy Copy</span>
                      {showPolicies ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    </button>
                    {showPolicies && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
                        <textarea
                          rows={2}
                          value={form?.shipping_policy || ''}
                          onChange={e => updateField('shipping_policy', e.target.value)}
                          className="input-field text-xs"
                          placeholder="Shipping policy text"
                        />
                        <textarea
                          rows={2}
                          value={form?.return_policy || ''}
                          onChange={e => updateField('return_policy', e.target.value)}
                          className="input-field text-xs"
                          placeholder="Return policy text"
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* eBay Leaf Category & Required Item Specifics */}
            <div
              data-fix-anchor="fix-anchor-ebay-specifics"
              className={`rounded-xl bg-slate-950/60 border border-slate-800 p-3 space-y-3 ${anchorRing('fix-anchor-ebay-specifics')}`}
            >
              <GuidedFixBanner
                guide={activeFixGuide}
                anchorId="fix-anchor-ebay-specifics"
                onDismiss={onDismissFixGuide}
                onBackToReadiness={onBackToReadiness}
              />
              <EbayCategoryPicker
                ebayCategoryId={ebayCategoryId}
                ebayCategoryPath={ebayCategoryPath}
                onChangeCategory={handleChangeCategory}
                onSuggest={handleSuggestCategory}
                suggestions={categorySuggestions}
                loadingSuggest={loadingCategorySuggest}
              />
              <div
                data-testid="listing-category-checklist-bar"
                className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 space-y-2 text-[11px]"
              >
                {categoryChecklist.conditionPolicy.status === 'standard_allowed' && (
                  <div
                    data-testid="listing-policy-not-required-note"
                    className="flex flex-wrap items-center gap-1.5 text-emerald-200"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span className="font-semibold">{categoryChecklist.conditionPolicy.label}:</span>
                    <span className="text-slate-300">{categoryChecklist.conditionPolicy.note}</span>
                  </div>
                )}
                {categoryChecklist.items.filter(entry => entry.status !== 'complete').length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mr-1">
                      Checklist:
                    </span>
                    {categoryChecklist.items.filter(entry => entry.status !== 'complete').map(entry => (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => {
                          if (typeof document === 'undefined' || !entry.focusInputId) return;
                          const target = document.getElementById(entry.focusInputId);
                          if (!target) return;
                          let ancestor = target.parentElement;
                          while (ancestor) {
                            if (ancestor.tagName === 'DETAILS' && !ancestor.open) {
                              ancestor.open = true;
                            }
                            ancestor = ancestor.parentElement;
                          }
                          if (typeof target.scrollIntoView === 'function') {
                            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          }
                          if (typeof target.focus === 'function') {
                            try { target.focus({ preventScroll: true }); } catch (_) {}
                          }
                        }}
                        className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border cursor-pointer transition-colors ${
                          entry.priority === 'required' || entry.status === 'needs_review'
                            ? 'bg-amber-500/15 text-amber-200 border-amber-500/35 hover:bg-amber-500/25'
                            : 'bg-cyan-500/10 text-cyan-200 border-cyan-500/30 hover:bg-cyan-500/20'
                        }`}
                      >
                        {entry.label}
                      </button>
                    ))}
                  </div>
                )}
                {capabilityFlags !== null && (
                  <div
                    data-testid="listing-capability-status-line"
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-400"
                  >
                    {categoryChecklist.capabilityRows.map(row => (
                      <span key={row.key}>
                        <strong className="text-slate-300">{row.label}:</strong>{' '}
                        <span className={row.ready ? 'text-emerald-300' : 'text-slate-400'}>
                          {row.statusText}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {conditionDescriptorDefs.length > 0 && (
                <div data-fix-anchor="fix-anchor-condition" className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 space-y-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                    {`eBay Condition Details${ebayCategoryId ? ` (#${ebayCategoryId})` : ''}`}
                  </span>
                  {conditionDescriptorDefs.map(def => {
                    const defId = String(def?.condition_descriptor_id || '').trim();
                    const defName = def?.condition_descriptor_name || defId;
                    const values = Array.isArray(def?.values) ? def.values : [];
                    const isFreeText = def?.mode === 'FREE_TEXT' || values.length === 0;
                    const isMulti = !isFreeText && def?.cardinality === 'MULTI';
                    const rawValue = conditionDescriptorValues?.[defId];
                    const currentText = conditionDescriptorInfo?.[defId] || '';
                    return (
                      <div key={defId} className="space-y-1">
                        <label htmlFor={`listing-condition-descriptor-${defId}`} className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                          {defName}{def?.required === true ? ' *' : ''}
                        </label>
                        {isFreeText ? (
                          <input
                            id={`listing-condition-descriptor-${defId}`}
                            type="text"
                            value={currentText}
                            maxLength={def?.max_length || 64}
                            onChange={e => {
                              descriptorTouchedRef.current.add(defId);
                              updateField('condition_descriptors', {
                                condition_id: String(matchedPolicyOption?.condition_id || ''),
                                values: { ...(conditionDescriptorValues || {}) },
                                additional_info: { ...(conditionDescriptorInfo || {}), [defId]: e.target.value }
                              });
                            }}
                            className="input-field text-xs"
                          />
                        ) : (
                          <select
                            id={`listing-condition-descriptor-${defId}`}
                            multiple={isMulti}
                            value={isMulti ? (Array.isArray(rawValue) ? rawValue : []) : String(rawValue == null ? '' : rawValue)}
                            onChange={e => {
                              descriptorTouchedRef.current.add(defId);
                              const nextVal = isMulti
                                ? Array.from(e.target.selectedOptions || []).map(o => o.value).filter(Boolean)
                                : e.target.value;
                              updateField('condition_descriptors', {
                                condition_id: String(matchedPolicyOption?.condition_id || ''),
                                values: { ...(conditionDescriptorValues || {}), [defId]: nextVal },
                                additional_info: { ...(conditionDescriptorInfo || {}) }
                              });
                            }}
                            className="input-field text-xs"
                          >
                            {!isMulti && <option value="">{`Select ${String(defName).toLowerCase()}...`}</option>}
                            {values.map(v => <option key={`${defId}-${v.id}`} value={v.id}>{v.content}</option>)}
                          </select>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {ebayCategoryId && (
                <EbayAspectFields
                  aspectDefs={effectiveAspectDefs}
                  aspectValues={aspectValues}
                  onChangeAspect={handleChangeAspect}
                  missingRequired={missingAspectNames}
                  loadingAspects={effectiveAspectsLoading}
                  error={effectiveAspectsError}
                  categoryId={ebayCategoryId}
                />
              )}
            </div>

            {/* Live HTML / Text Preview */}
            <ListingPreviewPane
              format={format}
              setFormat={setFormat}
              textBody={curEbay.textBody}
              htmlBody={curEbay.htmlBody}
              insertHtml={curEbay.insertHtml}
              copiedField={copiedField}
              onCopy={(val, key) => copyToClipboard(val, key)}
            />
          </div>
        )}

        {/* Facebook Channel Copy Body */}
        {platform === 'facebook' && (
          <FacebookListingPanel
            item={{ ...item, current_list_price: resolvedListingPrice.price ?? item?.current_list_price }}
            curFacebook={curFacebook}
            deliveryMode={fbDeliveryMode}
            onChangeDeliveryMode={setFbDeliveryMode}
            pickupArea={fbPickupArea}
            onChangePickupArea={(val) => {
              setFbPickupArea(val);
              persistFbPickupArea(val);
            }}
            customLocalPrice={fbCustomLocalPrice}
            onChangeCustomLocalPrice={setFbCustomLocalPrice}
            copiedField={copiedField}
            fbCopyNotice={fbCopyNotice}
            onDismissCopyNotice={() => setFbCopyNotice('')}
            onCopy={copyToClipboard}
            onOpenAiTitleSuggestions={() => handleOpenAiWithScope(AI_SCOPE_IDS.TITLE_SUGGESTIONS)}
            hasCustomTitle={Boolean(customChannelTitles.facebook.trim())}
            onResetCustomTitle={() => setChannelTitle('facebook', '')}
          />
        )}

        {/* Whatnot / Mercari / Reverb Copy Bodies */}
        {(platform === 'whatnot' || platform === 'mercari' || platform === 'reverb') && (
          <PlatformQuickCopyPanels
            platform={platform}
            curWhatnot={curWhatnot}
            curMercari={curMercari}
            curReverb={curReverb}
            format={format}
            setFormat={setFormat}
            copiedField={copiedField}
            onCopy={copyToClipboard}
            onOpenAiTitleSuggestions={() => handleOpenAiWithScope(AI_SCOPE_IDS.TITLE_SUGGESTIONS)}
            customChannelTitles={customChannelTitles}
            onResetCustomTitle={(ch) => setChannelTitle(ch, '')}
          />
        )}
      </section>

      {/* ================================================================= */}
      {/* SECTION 2: PRICE                                                  */}
      {/* ================================================================= */}
      <section
        id="listing-section-price"
        data-testid="listing-section-price"
        className="p-4 rounded-2xl bg-slate-900/85 border border-slate-800 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
              <DollarSign className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider text-emerald-300">
                2. Price
              </h3>
              <p className="text-[11px] text-slate-400">
                Single source of truth for current listing price, suggested price, floor, and market comps.
              </p>
            </div>
          </div>

          {onSwitchTab && (
            <button
              type="button"
              onClick={() => onSwitchTab('pricing')}
              className="text-[11px] font-semibold text-blue-300 hover:text-blue-200 underline cursor-pointer"
            >
              Landed COGS ({fmtCurrency(landedCost)}) - Edit on Pricing &amp; Profit
            </button>
          )}
        </div>

        {/* Single Suggested Price Card (with Basis) + Floor + Current + Landed */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Active Listing Price (never blank on Listed item) */}
          <div
            data-fix-anchor="fix-anchor-pricing-controls"
            className={`p-3 rounded-xl bg-slate-950/80 border border-emerald-500/40 space-y-1.5 ${anchorRing('fix-anchor-pricing-controls')}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-pricing-controls"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
            />
            <div className="flex items-center justify-between gap-1">
              <label htmlFor="listing-current-price" className="text-[11px] font-bold text-slate-200">
                Listing Price ($)
              </label>
              <span
                data-testid="listing-price-source"
                className="px-1.5 py-0.5 rounded text-[9.5px] font-mono font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                title={`Resolved from ${resolvedListingPrice.sourceLabel}`}
              >
                Source: {resolvedListingPrice.sourceLabel}
              </span>
            </div>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
              <input
                id="listing-current-price"
                type="number"
                step="0.01"
                data-fix-focus="true"
                value={sanitizeNumericInputDisplay(resolvedListingPrice.formatted || form?.current_list_price, 2, true)}
                onChange={e => updateField('current_list_price', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(form?.current_list_price ?? '')) updateField('current_list_price', formatted);
                }}
                className="input-field text-sm pl-7 font-mono text-emerald-300 font-black bg-slate-900 border-emerald-500/40"
                placeholder="0.00"
              />
            </div>
          </div>

          {/* One Suggested Price with Basis */}
          <div className="p-3 rounded-xl bg-slate-950/80 border border-amber-500/35 space-y-1.5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-bold text-amber-300">Suggested Price</span>
                <TrendingUp className="w-3.5 h-3.5 text-amber-400" />
              </div>
              <div className="text-lg font-black font-mono text-amber-300" data-testid="single-suggested-price">
                {singleSuggested.price > 0 ? fmtCurrency(singleSuggested.price) : '--'}
              </div>
              <div className="text-[10.5px] text-slate-400">{singleSuggested.basis}</div>
            </div>
            {singleSuggested.price > 0 && (
              <button
                type="button"
                disabled={Boolean(compsDraft?.saving) || suggestedApplyGuard.blocked}
                onClick={handleApplySuggestedPrice}
                className="mt-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 disabled:opacity-40 cursor-pointer flex items-center justify-center gap-1"
              >
                {appliedSuggested ? <CheckCircle2 className="w-3 h-3" /> : <Zap className="w-3 h-3" />}
                <span>{appliedSuggested ? 'Applied!' : `Apply ${fmtCurrency(singleSuggested.price)}`}</span>
              </button>
            )}
          </div>

          {/* Floor (Hard Floor + Break-Even Readout) */}
          <div
            data-fix-anchor="fix-anchor-floor-price"
            className={`p-3 rounded-xl bg-slate-950/80 border border-cyan-500/35 space-y-1.5 ${anchorRing('fix-anchor-floor-price')}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-floor-price"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
            />
            <div className="flex items-center justify-between gap-1">
              <label htmlFor="listing-floor-price" className="text-[11px] font-bold text-cyan-300">
                Floor ($)
              </label>
              <span className="text-[10px] font-mono text-slate-400">
                Break-even: {breakEvenFloor > 0 ? fmtCurrency(breakEvenFloor) : '--'}
              </span>
            </div>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
              <input
                id="listing-floor-price"
                type="number"
                step="0.01"
                data-fix-focus="true"
                value={sanitizeNumericInputDisplay(form?.floor_price, 2, true)}
                onChange={e => updateField('floor_price', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(form?.floor_price ?? '')) updateField('floor_price', formatted);
                }}
                className="input-field text-sm pl-7 font-mono text-cyan-300 font-bold bg-slate-900"
                placeholder={breakEvenFloor > 0 ? breakEvenFloor.toFixed(2) : '0.00'}
              />
            </div>
            <div className={`text-[10.5px] font-mono ${floorSpread != null && floorSpread < 0 ? 'text-rose-400' : 'text-emerald-300'}`}>
              {floorSpread != null
                ? `Spread: ${floorSpread >= 0 ? '+' : '-'}${fmtCurrency(Math.abs(floorSpread))} (${floorSpreadPct != null ? `${(floorSpreadPct * 100).toFixed(1)}%` : '--'})`
                : 'Spread: --'}
            </div>
          </div>

          {/* Read-only Landed Cost & Buy-It-Now Target */}
          <div className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-bold text-blue-300">Landed Cost (COGS)</span>
              <span className="font-mono font-black text-blue-300">{fmtCurrency(landedCost)}</span>
            </div>
            <div>
              <label className="block text-[10.5px] font-semibold text-slate-400 mb-1">Buy-It-Now Target ($)</label>
              <div className="relative">
                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
                <input
                  type="number"
                  step="0.01"
                  value={sanitizeNumericInputDisplay(form?.buy_it_now_price, 2, true)}
                  onChange={e => updateField('buy_it_now_price', e.target.value)}
                  onBlur={e => {
                    const formatted = formatCurrencyInput(e.target.value);
                    if (formatted !== String(form?.buy_it_now_price ?? '')) updateField('buy_it_now_price', formatted);
                  }}
                  className="input-field text-xs pl-6 font-mono text-amber-300 font-bold bg-slate-900"
                  placeholder="Optional"
                />
              </div>
            </div>
          </div>
        </div>

        {singleSuggested.price > 0 && suggestedApplyGuard.blocked && (
          <div className="p-2.5 rounded-lg bg-rose-950/50 border border-rose-500/40 text-rose-200 text-xs font-medium" role="alert">
            {suggestedApplyGuard.warningMessage}
          </div>
        )}

        {/* Secondary price story reference strip (explicitly non-Suggested) */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs font-mono" data-testid="listing-price-story-strip">
          <div className="px-3 py-2 rounded-lg bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-sans font-semibold text-slate-400">
              Cost-plus target ({Math.round(targetMarginPctNum)}% margin)
            </span>
            <strong className="text-slate-100">
              {targetAskingPrice > 0 ? fmtCurrency(targetAskingPrice) : '--'}
            </strong>
          </div>
          <div className="px-3 py-2 rounded-lg bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-sans font-semibold text-slate-400">
              Market median (landed)
            </span>
            <strong className="text-cyan-300">
              {marketPriceCtx.landedMedian != null ? fmtCurrency(marketPriceCtx.landedMedian) : '--'}
            </strong>
          </div>
          <div className="px-3 py-2 rounded-lg bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-sans font-semibold text-slate-400">
              Market range{marketPriceCtx.marketRange ? ` (${marketPriceCtx.marketRange.basis})` : ''}
            </span>
            <strong className="text-slate-200">
              {marketPriceCtx.marketRange
                ? `${fmtCurrency(marketPriceCtx.marketRange.min)} - ${fmtCurrency(marketPriceCtx.marketRange.max)}`
                : '--'}
            </strong>
          </div>
        </div>

        {/* Shipping, Margin & Promoted Ad Rate Controls (single editable home) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-slate-800/80">
          <div className="space-y-1.5">
            <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300">
              <span>Buyer Shipping ($)</span>
              <span className={isFreeShipping ? 'text-emerald-400 text-[10px]' : 'text-blue-400 text-[10px]'}>
                {isFreeShipping ? 'Free' : `+$${Number(shippingCharged).toFixed(2)}`}
              </span>
            </label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={sanitizeNumericInputDisplay(form?.buyer_shipping_cost, 2, true)}
              onChange={e => updateField('buyer_shipping_cost', e.target.value)}
              onBlur={e => {
                const formatted = formatCurrencyInput(e.target.value);
                if (formatted !== String(form?.buyer_shipping_cost ?? '')) updateField('buyer_shipping_cost', formatted);
              }}
              className="input-field text-xs font-mono bg-slate-950"
              placeholder="0.00"
            />
            <div className="flex flex-wrap gap-1">
              {['0.00', '4.50', '8.50', '15.95'].map(val => (
                <button
                  key={val}
                  type="button"
                  onClick={() => updateField('buyer_shipping_cost', val)}
                  className="px-1.5 py-0.5 text-[10px] rounded bg-slate-950 border border-slate-800 text-slate-300 hover:text-white cursor-pointer"
                >
                  {val === '0.00' ? 'Free' : `$${val}`}
                </button>
              ))}
            </div>
          </div>

          <div
            data-fix-anchor="fix-anchor-outbound-shipping"
            className={`space-y-1.5 rounded-lg ${anchorRing('fix-anchor-outbound-shipping')}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-outbound-shipping"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
            />
            <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300">
              <span>Est. Label Cost ($)</span>
              <span className="text-[10px] font-mono text-amber-400">min ${DEFAULT_EST_SHIPPING_COST.toFixed(2)}</span>
            </label>
            <input
              type="number"
              step="0.01"
              min="6.95"
              data-fix-focus="true"
              value={form?.est_shipping_cost ?? ''}
              onChange={e => updateField('est_shipping_cost', e.target.value)}
              onBlur={() => {
                const clamped = enforceMinShippingCost(form?.est_shipping_cost).toFixed(2);
                if (clamped !== String(form?.est_shipping_cost ?? '')) updateField('est_shipping_cost', clamped, true);
              }}
              className="input-field text-xs font-mono bg-slate-950"
              placeholder="6.95"
            />
            <div className="flex flex-wrap gap-1">
              {['6.95', '9.95', '14.50', '18.00'].map(val => (
                <button
                  key={val}
                  type="button"
                  onClick={() => updateField('est_shipping_cost', val, true)}
                  className="px-1.5 py-0.5 text-[10px] rounded bg-slate-950 border border-slate-800 text-slate-300 hover:text-white cursor-pointer"
                >
                  ${val}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-semibold text-slate-300">Target Profit Margin (%)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              value={sanitizeNumericInputDisplay(form?.target_margin_pct, 2, false)}
              onChange={e => updateField('target_margin_pct', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(form?.target_margin_pct ?? '')) updateField('target_margin_pct', formatted);
              }}
              className="input-field text-xs font-mono text-blue-300 font-bold bg-slate-950"
              placeholder="15"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-semibold text-slate-300">Promoted Ad Rate (%)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              max="20"
              value={sanitizeNumericInputDisplay(form?.ebay_promoted_rate, 2, false)}
              onChange={e => updateField('ebay_promoted_rate', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(form?.ebay_promoted_rate ?? '')) updateField('ebay_promoted_rate', formatted);
              }}
              className="input-field text-xs font-mono text-amber-300 font-bold bg-slate-950"
              placeholder="0.0"
            />
          </div>
        </div>

        {/* Plain-English Promoted Listings Controls (zero new tabs) */}
        <PromotedListingsPanel
          item={item}
          form={form}
          isSold={isSold}
          promotedRate={promotedRate}
          onRateSynced={(nextRate) => updateField('ebay_promoted_rate', String(nextRate))}
        />

        {/* Inline Market Comps (same single tab, zero second modal) */}
        {compsSlot}

        {/* Read-only Channel Economics Comparison */}
        {channelEconomics && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800/80 text-[11px] font-mono">
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2">
              <span className="font-sans font-bold text-slate-300">eBay Shipped Net</span>
              <span className={channelEconomics.ebay.net_profit >= 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                {channelEconomics.ebay.net_profit >= 0 ? '+' : ''}{fmtCurrency(channelEconomics.ebay.net_profit)} ({formatPercent(channelEconomics.ebay.margin_pct, 1)})
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-blue-500/25 flex items-center justify-between gap-2">
              <span className="font-sans font-bold text-blue-300">FB Local Pickup Net (0%)</span>
              <span className={channelEconomics.local.net_profit >= 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                {channelEconomics.local.net_profit >= 0 ? '+' : ''}{fmtCurrency(channelEconomics.local.net_profit)} ({formatPercent(channelEconomics.local.margin_pct, 1)})
              </span>
            </div>
          </div>
        )}
      </section>

      {/* ================================================================= */}
      {/* SECTION 3: CHANNELS & PUSH                                        */}
      {/* ================================================================= */}
      <section
        id="listing-section-channels"
        data-testid="listing-section-channels"
        className="p-4 rounded-2xl bg-slate-900/85 border border-slate-800 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400 shrink-0">
              <ShoppingBag className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider text-cyan-300">
                3. Channels &amp; Push
              </h3>
              <p className="text-[11px] text-slate-400">
                Channel connection status, sync preview, and single Push to eBay control.
              </p>
            </div>
          </div>
          {isEbaySynced && (
            <span className="text-[11px] font-mono text-emerald-400 font-bold bg-emerald-500/10 px-2.5 py-0.5 rounded-full border border-emerald-500/30">
              eBay Item #{form.ebay_listing_id}
            </span>
          )}
        </div>

        {/* Single Push to eBay Card (the ONE Push button in the entire modal) */}
        <div className="p-3.5 rounded-xl bg-gradient-to-r from-blue-950/40 via-slate-950/80 to-amber-950/25 border border-blue-500/30 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1 min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Globe className="w-4 h-4 text-blue-400 shrink-0" />
                <span className="text-xs font-bold text-slate-100">eBay Sync &amp; Push</span>
                {isEbaySynced && (
                  <a
                    href={`https://www.ebay.com/itm/${form.ebay_listing_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-amber-400 hover:text-amber-300 underline font-mono"
                  >
                    <ExternalLink className="w-3 h-3" /> View on eBay
                  </a>
                )}
              </div>
              <p className="text-[11px] text-slate-300">
                {pushButtonExplanation}
              </p>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11px]">
                <span className="text-slate-300">
                  Description:{' '}
                  <strong className={descriptionSync?.status === 'differs' ? 'text-amber-300' : descriptionSync?.status === 'in_sync' ? 'text-emerald-300' : 'text-slate-400'}>
                    {descriptionSync?.status === 'differs' ? 'Differs from eBay' : descriptionSync?.status === 'in_sync' ? 'In sync' : 'Not yet compared'}
                  </strong>
                </span>
                <span className="text-slate-300">
                  Item Specifics:{' '}
                  <strong className={aspectsSync?.status === 'differs' ? 'text-amber-300' : aspectsSync?.status === 'in_sync' ? 'text-emerald-300' : 'text-slate-400'}>
                    {aspectsSync?.status === 'differs' ? 'Differs from eBay' : aspectsSync?.status === 'in_sync' ? 'Matches eBay' : 'Not yet compared'}
                  </strong>
                </span>
                <span className="text-slate-300">
                  Condition Description:{' '}
                  <strong className={conditionDescriptionSync?.status === 'differs' ? 'text-amber-300' : conditionDescriptionSync?.status === 'in_sync' ? 'text-emerald-300' : 'text-slate-400'}>
                    {conditionDescriptionSync?.status === 'differs' ? 'Differs from eBay' : conditionDescriptionSync?.status === 'in_sync' ? 'Matches eBay' : 'Not yet compared'}
                  </strong>
                </span>
              </div>
            </div>

            <div className="flex flex-col items-end gap-1 shrink-0">
              <button
                type="button"
                onClick={handleSinglePushAction}
                disabled={publishingEbay}
                data-testid="single-push-to-ebay-btn"
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-950 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 flex items-center gap-1.5 shadow-md shadow-amber-500/20 cursor-pointer whitespace-nowrap"
              >
                {publishingEbay ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpRight className="w-3.5 h-3.5" />}
                <span>{publishingEbay ? 'Preparing...' : pushButtonLabel}</span>
              </button>
              <span className="text-[10px] text-slate-400 max-w-[220px] text-right">
                Preview before apply, never auto-pushes.
              </span>
            </div>
          </div>

          {hasPolicyOptions && !isConditionAllowed && (
            <div className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/40 text-amber-200 text-[11px] flex flex-wrap items-center justify-between gap-2">
              <span>{`Condition "${form?.item_condition}" is not allowed for category ${ebayCategoryId}. Allowed: ${allowedPolicyLabels.join(', ')}.`}</span>
              {suggestedPolicyLabel && (
                <button
                  type="button"
                  onClick={() => updateField('item_condition', suggestedPolicyLabel)}
                  className="px-2 py-0.5 rounded bg-amber-400/20 text-amber-100 border border-amber-400/40 font-bold cursor-pointer"
                >
                  {`Use ${suggestedPolicyLabel}`}
                </button>
              )}
            </div>
          )}

          {publishResult && (
            <div className={`p-2.5 rounded-lg text-xs flex items-center gap-2 border ${
              publishResult.success
                ? 'bg-emerald-950/60 text-emerald-200 border-emerald-500/40'
                : 'bg-rose-950/60 text-rose-200 border-rose-500/40'
            }`}>
              {publishResult.success ? <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" /> : <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />}
              <span className="flex-1 break-words">
                {publishResult.success
                  ? `eBay listing #${publishResult.listing_id} updated.${publishResult.warning ? ` (${publishResult.warning})` : ''}`
                  : publishResult.error}
              </span>
            </div>
          )}
        </div>

        {/* eBay Listing Connection Hub (Paired vs Pairing Picker) */}
        {isEbaySynced && !showChangePicker ? (
          <div className="p-3.5 rounded-xl bg-emerald-950/15 border border-emerald-500/30 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span className="text-xs font-bold text-emerald-300">Live eBay Listing Connected</span>
                {!String(form.ebay_offer_id || item?.ebay_offer_id || '').trim() && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                    Seller Hub (Legacy)
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {isRelistEligible && (
                  <button
                    type="button"
                    disabled={relistPreviewLoading || relistExecuting}
                    onClick={handlePreviewRelist}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-amber-200 bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 flex items-center gap-1 cursor-pointer"
                  >
                    {relistPreviewLoading ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                    <span>Relist on eBay</span>
                  </button>
                )}
                {!String(form.ebay_offer_id || item?.ebay_offer_id || '').trim() && (
                  <button
                    type="button"
                    disabled={migratePreviewLoading || migrateExecuting}
                    onClick={handlePreviewMigration}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 flex items-center gap-1 cursor-pointer"
                  >
                    {migratePreviewLoading ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowUpRight className="w-3 h-3" />}
                    <span>Migrate to Inventory API</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={syncingEbay}
                  onClick={() => handleSyncWithEbay && handleSyncWithEbay()}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-emerald-300 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 flex items-center gap-1 cursor-pointer"
                >
                  {syncingEbay ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                  <span>Pull from eBay</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowChangePicker(true)}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 flex items-center gap-1 cursor-pointer"
                >
                  <Edit2 className="w-3 h-3" />
                  <span>Change</span>
                </button>
                <button
                  type="button"
                  onClick={() => updateField('ebay_listing_id', '')}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-slate-400 hover:text-red-400 bg-slate-900 border border-slate-700 flex items-center gap-1 cursor-pointer"
                >
                  <Unlink className="w-3 h-3" />
                  <span>Unlink</span>
                </button>
              </div>
            </div>

            {relistMsg && (
              <div className="p-2 rounded-lg text-xs border border-amber-500/30 bg-slate-950 text-amber-200">{relistMsg.text}</div>
            )}
            {relistPreview && (
              <div className="p-2.5 rounded-xl bg-slate-950 border border-amber-500/40 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-200">Confirm relist old #{relistPreview.old_ebay_listing_id || 'none'}?</span>
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => setRelistPreview(null)} className="px-2.5 py-1 rounded bg-slate-800 text-slate-300 cursor-pointer">Cancel</button>
                  <button type="button" onClick={handleExecuteRelist} disabled={relistExecuting} className="px-2.5 py-1 rounded bg-amber-400 text-slate-950 font-bold cursor-pointer">Confirm Relist</button>
                </div>
              </div>
            )}
            {migrateMsg && (
              <div className="p-2 rounded-lg text-xs border border-amber-500/30 bg-slate-950 text-amber-200">{migrateMsg.text}</div>
            )}
            {migratePreview && (
              <div className="p-2.5 rounded-xl bg-slate-950 border border-amber-500/40 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-200">Confirm migrate #{migratePreview.ebay_listing_id} to Inventory API?</span>
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => setMigratePreview(null)} className="px-2.5 py-1 rounded bg-slate-800 text-slate-300 cursor-pointer">Cancel</button>
                  <button type="button" onClick={handleConfirmMigration} disabled={migrateExecuting} className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-bold cursor-pointer">Confirm Migration</button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-800">
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Sales Platform</label>
                <select
                  value={form.platform || 'eBay'}
                  onChange={e => onPlatformChange ? onPlatformChange(e.target.value) : updateField('platform', e.target.value)}
                  className="input-field text-xs text-amber-300 bg-slate-900 border-slate-700 font-semibold"
                >
                  {allPlatforms.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Inventory Status</label>
                <select
                  value={form.status}
                  onChange={e => updateField('status', e.target.value)}
                  className="input-field text-xs text-white bg-slate-900 border-slate-700 font-semibold"
                >
                  {ALL_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Listing Format</label>
                <select
                  value={form.listing_format || 'Fixed Price'}
                  onChange={e => updateField('listing_format', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                >
                  {LISTING_FORMATS.map(f => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Date Listed</label>
                <input
                  type="date"
                  value={form.date_listed || ''}
                  onChange={e => updateField('date_listed', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-slate-200">
                  {isEbaySynced ? 'Change Paired eBay Listing' : 'Pair with Active eBay Listing'}
                </span>
                {isEbaySynced && (
                  <button type="button" onClick={() => setShowChangePicker(false)} className="text-[11px] text-slate-400 underline cursor-pointer">
                    Cancel
                  </button>
                )}
              </div>
              <div className="p-0.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center text-xs">
                <button
                  type="button"
                  onClick={() => setPairingMode('browse')}
                  className={`px-2.5 py-1 rounded-md font-medium cursor-pointer ${pairingMode === 'browse' ? 'bg-amber-500 text-slate-950 font-bold' : 'text-slate-400'}`}
                >
                  Browse ({ebayListings.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPairingMode('manual')}
                  className={`px-2.5 py-1 rounded-md font-medium cursor-pointer ${pairingMode === 'manual' ? 'bg-amber-500 text-slate-950 font-bold' : 'text-slate-400'}`}
                >
                  Enter ID / URL
                </button>
              </div>
            </div>

            {pairingMode === 'browse' ? (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={ebaySearch}
                      onChange={e => setEbaySearch && setEbaySearch(e.target.value)}
                      placeholder="Search active listings by Title, SKU, or 12-digit ID..."
                      className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={loadingEbayListings}
                    onClick={() => fetchActiveListings && fetchActiveListings(true)}
                    className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingEbayListings ? 'animate-spin' : ''}`} />
                  </button>
                </div>
                {suggestedMatch && !hasSearchQuery && (
                  <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-2 text-xs">
                    <span className="truncate text-amber-200 font-semibold">Suggested: {suggestedMatch.title} (#{suggestedMatch.listing_id})</span>
                    <button type="button" onClick={() => executePair(suggestedMatch)} className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-bold shrink-0 cursor-pointer">
                      Pair
                    </button>
                  </div>
                )}
                <div className="max-h-48 overflow-y-auto space-y-1.5">
                  {(hasSearchQuery ? filteredListings : ebayListings).slice(0, 30).map(l => (
                    <div key={l.listing_id || l.sku} className="p-2 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-slate-100 font-semibold">{l.title}</div>
                        <div className="text-[10.5px] font-mono text-slate-400">#{l.listing_id} {l.sku ? `• ${l.sku}` : ''} {l.price != null ? `• $${Number(l.price).toFixed(2)}` : ''}</div>
                      </div>
                      <button type="button" onClick={() => executePair(l)} className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-bold shrink-0 cursor-pointer">
                        <Link2 className="w-3 h-3 inline mr-1" />Pair
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={manualInput}
                    onChange={e => { setManualInput(e.target.value); setManualError(''); }}
                    placeholder="12-digit eBay Item ID or full URL"
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-mono text-white"
                  />
                  <button
                    type="button"
                    disabled={isPairingManual || !manualInput.trim()}
                    onClick={async () => {
                      const cleanId = extractEbayId(manualInput);
                      if (!cleanId) { setManualError('Enter a valid 12-digit eBay Item ID or URL.'); return; }
                      setIsPairingManual(true);
                      try {
                        await executePair(cleanId);
                        setManualInput('');
                      } catch (e) {
                        setManualError(e?.message || 'Pairing failed.');
                      } finally {
                        setIsPairingManual(false);
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold text-xs cursor-pointer"
                  >
                    Pair &amp; Fetch
                  </button>
                </div>
                {manualError && <p className="text-xs text-rose-400 flex items-center gap-1"><Info className="w-3 h-3" />{manualError}</p>}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-800">
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Sales Platform</label>
                <select
                  value={form.platform || 'eBay'}
                  onChange={e => onPlatformChange ? onPlatformChange(e.target.value) : updateField('platform', e.target.value)}
                  className="input-field text-xs text-amber-300 bg-slate-900 border-slate-700 font-semibold"
                >
                  {allPlatforms.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Inventory Status</label>
                <select
                  value={form.status}
                  onChange={e => updateField('status', e.target.value)}
                  className="input-field text-xs text-white bg-slate-900 border-slate-700 font-semibold"
                >
                  {ALL_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Listing Format</label>
                <select
                  value={form.listing_format || 'Fixed Price'}
                  onChange={e => updateField('listing_format', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                >
                  {LISTING_FORMATS.map(f => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Date Listed</label>
                <input
                  type="date"
                  value={form.date_listed || ''}
                  onChange={e => updateField('date_listed', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                />
              </div>
            </div>
          </div>
        )}

        {/* Active Channel Cross-Channel Tracker */}
        <CrossChannelSyncBar
          item={item}
          platform={platform}
          activePlatformData={activePlatformData}
          platformListings={platformListings}
          loadingListings={loadingPlatformListings}
          channelMeta={channelMeta}
          onUpsertChannel={handleUpsertChannelStatus}
          onDeleteChannel={handleDeleteChannelStatus}
        />

        {/* All Tracked Cross-Platform Listings + Bundle Ties */}
        {item?.id && (
          <PlatformListingsCard
            itemId={item.id}
            onOpenFacebookPanel={() => {
              setPlatform('facebook');
              scrollToSection('listing-section-copy');
            }}
          />
        )}
        <BundleTieCard item={item} onBundleUpdated={onBundleUpdated} />

        {/* Marketplace Quick Links */}
        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-800/80 text-[11px]">
          <a href="https://www.ebay.com/sl/prelist/suggest" target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:text-blue-300 font-medium">eBay Sell Hub</a>
          <a href="https://www.facebook.com/marketplace/create/item" target="_blank" rel="noopener noreferrer" className="text-sky-400 hover:text-sky-300 font-medium">FB Marketplace</a>
          <a href="https://www.mercari.com/sell/" target="_blank" rel="noopener noreferrer" className="text-purple-400 hover:text-purple-300 font-medium">Mercari</a>
          <a href="https://www.whatnot.com" target="_blank" rel="noopener noreferrer" className="text-amber-400 hover:text-amber-300 font-medium">Whatnot</a>
          <a href="https://reverb.com/sell" target="_blank" rel="noopener noreferrer" className="text-orange-400 hover:text-orange-300 font-medium">Reverb</a>
        </div>
      </section>

      <ConfirmModal
        isOpen={republishConfirmOpen}
        title="Confirm Republish to eBay"
        message={`This item was previously listed as eBay listing #${publishAction.oldListingId || form.ebay_listing_id}. Republishing creates a NEW listing on eBay. Confirm you want to republish?`}
        confirmLabel={`Republish to eBay (old #${publishAction.oldListingId || form.ebay_listing_id})`}
        variant="warning"
        zIndexClass="z-[80]"
        loading={publishingEbay}
        onConfirm={async () => {
          setRepublishConfirmOpen(false);
          await executePublishNewToEbay({
            forceNew: true,
            confirmDuplicateListingId: String(publishAction.oldListingId || form.ebay_listing_id || '')
          });
        }}
        onCancel={() => setRepublishConfirmOpen(false)}
      />
    </div>
  );
}
