import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  DollarSign, TrendingUp, ShieldAlert, Sparkles, ExternalLink,
  CheckCircle2, Receipt, Tag, Percent, Calculator,
  Zap, ChevronDown, ChevronUp, ArrowUpRight, ShoppingBag,
  RefreshCw, Loader2, Search, X, Calendar, Unlink, Link2,
  Lock, Edit2, Truck, ListChecks, ArrowRight, Info, AlertTriangle
} from 'lucide-react';
import { ALL_STATUSES, LISTING_FORMATS, LISTING_STATUSES } from '../../utils/constants';
import { fmtCurrency, formatPercent, formatCurrencyInput, formatDecimalInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { getItemFloorMetrics } from '../../utils/pricingMetrics';
import { resolveSingleSuggestedPrice, extractMarketPriceContext } from '../../utils/listingPrice';
import { computeItemSummaryMetrics } from '../../utils/itemSummaryMetrics';
import { computeTargetPriceFromMargin, compareChannelEconomics } from '../../utils/feeEngine';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_EST_SHIPPING_COST,
  enforceMinShippingCost
} from '../../../functions/utils/constants.js';
import { previewMigrateEbayListing, executeMigrateEbayListing, previewRelistEbayItem, executeRelistEbayItem } from '../../utils/auctionApi';
import { getEbayPublishAction } from '../../../functions/utils/syncModel';
import { filterCompOutliers, evaluateApplyPriceGuard } from '../../../functions/utils/pricingComps.js';
import { BundleTieCard } from './BundleTieCard';
import { PlatformListingsCard } from './PlatformListingsCard';
import { GuidedFixBanner } from './GuidedFixBanner';

export function EditTabFinancials({
  section = 'pricing',
  compsSlot = null,
  acquisitionSlot = null,
  listingCopySlot = null,
  listingWindowSlot = null,
  updateCompDraft,
  form,
  updateField,
  item,
  liveFees,
  livePricing: livePricingProp,
  compsDraft,
  handleSaveComps,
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
  onBundleUpdated,
  onOpenCopyModal,
  descriptionSync = null,
  conditionDescriptionSync = null,
  aspectsSync = null,
  onReviewPush = null,
  activeFixGuide = null,
  onDismissFixGuide,
  onBackToReadiness,
  onSwitchTab,
  snapshotData = null
}) {
  const isPricingSection = section === 'pricing';
  const isListingSection = section === 'listing';
  const isFinAnchorActive = (id) => activeFixGuide?.anchorId === id;
  const finAnchorRing = (id) => (
    isFinAnchorActive(id)
      ? 'ring-2 ring-amber-400/90 border-amber-400/80 shadow-lg shadow-amber-500/15 transition-all'
      : ''
  );
  const [showFormulas, setShowFormulas] = useState(false);
  const [appliedSuggested, setAppliedSuggested] = useState(false);

  // Pairing workflow states
  const [pairingMode, setPairingMode] = useState('browse'); // 'browse' | 'manual'
  const [manualInput, setManualInput] = useState('');
  const [manualError, setManualError] = useState('');
  const [isPairingManual, setIsPairingManual] = useState(false);
  const [showChangePicker, setShowChangePicker] = useState(false);

  // Preview-first Seller Hub -> Inventory API migration state
  const [migratePreviewLoading, setMigratePreviewLoading] = useState(false);
  const [migrateExecuting, setMigrateExecuting] = useState(false);
  const [migratePreview, setMigratePreview] = useState(null);
  const [migrateMsg, setMigrateMsg] = useState(null);
  const migrateTriggerRef = useRef(null);
  const [relistPreviewLoading, setRelistPreviewLoading] = useState(false);
  const [relistExecuting, setRelistExecuting] = useState(false);
  const [relistPreview, setRelistPreview] = useState(null);
  const [relistMsg, setRelistMsg] = useState(null);
  const relistTriggerRef = useRef(null);

  useEffect(() => {
    if (!migratePreview) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !migrateExecuting) {
        e.preventDefault();
        setMigratePreview(null);
        setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [migratePreview, migrateExecuting]);

  const handlePreviewRelist = async () => {
    if (!item?.id) return;
    setRelistPreviewLoading(true);
    setRelistMsg(null);
    try {
      const preview = await previewRelistEbayItem(item.id);
      setRelistPreview(preview);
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
      const idempKey = `ui_relist_${item.id}_${Date.now()}`;
      const res = await executeRelistEbayItem(item.id, relistPreview.preview_token, idempKey);
      if (res?.ebay_listing_id) updateField('ebay_listing_id', res.ebay_listing_id);
      if (res?.ebay_offer_id) updateField('ebay_offer_id', res.ebay_offer_id);
      if (res?.ebay_inventory_sku) updateField('ebay_inventory_sku', res.ebay_inventory_sku);
      updateField('status', 'Listed');
      updateField('listing_status', 'Active');
      if (res?.quantity != null) updateField('quantity', res.quantity);
      setRelistPreview(null);
      setRelistMsg({
        type: 'success',
        text: `Relisted on eBay as #${res?.ebay_listing_id} (SKU ${res?.ebay_inventory_sku || form.sku || ''} preserved).`
      });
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
      const preview = await previewMigrateEbayListing(item.id);
      setMigratePreview(preview);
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
      setMigrateMsg({
        type: 'success',
        text: res?.message || `Migrated listing #${form.ebay_listing_id} to Inventory API.`
      });
    } catch (e) {
      setMigrateMsg({ type: 'error', text: e?.message || 'Migration failed.' });
    } finally {
      setMigrateExecuting(false);
    }
  };

  const isSold = form.status === 'Sold' || item?.status === 'Sold';
  const isEbaySynced = Boolean(form.ebay_listing_id);
  const isRelistEligible = !isSold && getEbayPublishAction({
    ebay_listing_id: form.ebay_listing_id || item?.ebay_listing_id,
    listing_status: form.listing_status || item?.listing_status,
    status: form.status || item?.status
  }).mode === 'republish';

  // Derived financial variables from shared canonical summary metrics helper
  const summaryMetrics = computeItemSummaryMetrics({
    item,
    form,
    sale,
    reconciliation,
    livePricing: livePricingProp
  });
  const {
    canonicalPricing,
    sellPrice,
    shippingCharged,
    isFreeShipping,
    basePrice,
    proratedShipping,
    proratedTax,
    proratedDiscount,
    bundleChildren,
    bundleChildrenCost,
    landedCost,
    prorationWeight,
    actualGross,
    actualBuyerShipping,
    actualTotalGross,
    actualFvf,
    actualPromotedFee,
    actualPaymentProcessingFee,
    actualShippingLabel,
    actualNetProceeds,
    actualNetProfit,
    actualMarginPct,
    actualRoiPct,
    breakEvenFloor,
    floorSpread,
    floorSpreadPct
  } = summaryMetrics;
  const effectiveLiveFees = liveFees || canonicalPricing.breakdown;

  const orderId = sale?.ebay_order_id ?? item?.ebay_order_id ?? item?.order_id;
  const buyerHandle = sale?.buyer_handle ?? item?.buyer_handle;
  const isReconciled = Boolean(sale?.fee_reconciled_at || reconciliation?.id || item?.fee_reconciled_at);
  const rawListingPriceAtSale = sale?.listing_price_at_sale ?? item?.listing_price_at_sale ?? null;
  const listingPriceAtSale = rawListingPriceAtSale != null && Number(rawListingPriceAtSale) > 0
    ? Number(rawListingPriceAtSale)
    : null;
  const showListingBasis = Boolean(
    isSold &&
    listingPriceAtSale != null &&
    Math.abs(listingPriceAtSale - Number(actualGross || 0)) >= 0.01
  );
  const salePriceSource = sale?.sale_price_source ?? item?.sale_price_source ?? null;

  // Outbound fulfillment & platform assumptions (pre-sale listing)
  const estShippingCost = enforceMinShippingCost(form.est_shipping_cost);
  const targetMarginPct = (parseFloat(form.target_margin_pct) || 15) / 100;
  const platformFeePct = (parseFloat(form.platform_fee_pct) || DEFAULT_PLATFORM_FEE_PCT * 100) / 100;
  const promotedRate = parseFloat(form.ebay_promoted_rate) || 0;
  const platformFlatFee = parseFloat(form.platform_flat_fee) || DEFAULT_PLATFORM_FLAT_FEE;

  // Cost-plus target model (target margin)
  const targetAskingPrice = computeTargetPriceFromMargin(
    landedCost,
    targetMarginPct,
    platformFeePct,
    promotedRate,
    estShippingCost,
    platformFlatFee,
    shippingCharged
  );

  // Comps Pricing Model
  const compsRecommended = compsDraft?.recommended_list_price ? parseFloat(compsDraft.recommended_list_price) : null;
  const soldVals = [compsDraft?.comp_1, compsDraft?.comp_2, compsDraft?.comp_3]
    .filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0)
    .map(Number);
  const soldAvg = soldVals.length > 0 ? soldVals.reduce((a, b) => a + b, 0) / soldVals.length : null;

  // Primary Suggested List Price via the single canonical resolver
  const activeCompVals = [compsDraft?.active_comp_1, compsDraft?.active_comp_2, compsDraft?.active_comp_3]
    .filter(v => v !== '' && v != null && !isNaN(Number(v)) && Number(v) > 0)
    .map(Number);
  const marketPriceCtx = extractMarketPriceContext({
    compsDraft,
    snapshotData,
    soldSlots: soldVals,
    activeSlots: activeCompVals
  });
  const singleSuggested = resolveSingleSuggestedPrice({
    compsRecommended: marketPriceCtx.compsRecommended,
    targetAskingPrice,
    storedSuggestedPrice: item?.suggested_list_price,
    soldCount: marketPriceCtx.soldCount,
    activeCount: marketPriceCtx.activeCount,
    landedMedian: marketPriceCtx.landedMedian,
    targetMarginPct: parseFloat(form.target_margin_pct) || 15
  });
  const effectiveSuggestedPrice = singleSuggested.price;
  const suggestedVariance = sellPrice > 0 && effectiveSuggestedPrice > 0 ? sellPrice - effectiveSuggestedPrice : null;

  const soldFilteredForGuard = filterCompOutliers(soldVals, { anchorPrice: item?.current_list_price, dedupe: true });
  const suggestedApplyGuard = evaluateApplyPriceGuard({
    targetPrice: compsRecommended || targetAskingPrice || 0,
    item: { ...item, ...form },
    minSellPrice: breakEvenFloor || item?.min_sell_price,
    soldAvg: soldFilteredForGuard.avg,
    median: soldFilteredForGuard.median
  });

  const handleApplySuggestedOrTarget = () => {
    if (compsRecommended && compsRecommended > 0) {
      if (suggestedApplyGuard.blocked) return;
      if (handleSaveComps) handleSaveComps(true);
      setAppliedSuggested(true);
      setTimeout(() => setAppliedSuggested(false), 3000);
      return;
    }
    if (targetAskingPrice > 0) {
      updateField('current_list_price', targetAskingPrice.toFixed(2));
      setAppliedSuggested(true);
      setTimeout(() => setAppliedSuggested(false), 3000);
    }
  };

  // Channel Routing Economics (eBay vs Local FB Marketplace)
  const channelEconomics = useMemo(() => {
    return compareChannelEconomics({
      current_list_price: sellPrice,
      unit_price: basePrice,
      true_total_cost: landedCost,
      buyer_shipping_cost: shippingCharged,
      est_shipping_cost: estShippingCost,
      platform_fee_pct: platformFeePct,
      platform_flat_fee: platformFlatFee,
      ebay_promoted_rate: promotedRate
    });
  }, [sellPrice, basePrice, landedCost, shippingCharged, estShippingCost, platformFeePct, platformFlatFee, promotedRate]);

  // Robust string normalizer
  const normalizeText = (str) =>
    (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  // Extract 12-digit eBay item ID from raw numbers or full URLs
  const extractEbayId = (input) => {
    if (!input) return null;
    const clean = input.trim();
    const m = clean.match(/(?:itm\/|item=|\b)(\d{12})\b/);
    return m ? m[1] : null;
  };

  // Smart search, ranking, and suggested match detection for active store listings
  const { filteredListings, detectedIdMatch, hasSearchQuery, suggestedMatch } = useMemo(() => {
    const rawQ = (ebaySearch || '').trim();
    const itemSku = normalizeText(form.sku || item?.sku || '');
    const athlete = normalizeText(item?.athlete_person || '');
    const itemName = normalizeText(item?.item_name || '');

    let bestSuggestion = null;
    if (ebayListings.length > 0) {
      const athleteTokens = athlete.split(' ').filter(t => t.length > 2);
      const nameTokens = itemName.split(' ').filter(t => t.length > 3 && !['signed', 'autographed', 'auto', 'jersey', 'card', 'photo', 'ball', 'bat', 'helmet', 'framed'].includes(t));

      let maxScore = 0;
      let topListing = null;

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
          const matchedNameTokens = nameTokens.filter(tok => lTitle.includes(tok));
          s += matchedNameTokens.length * 20;
        }

        if (s > maxScore) {
          maxScore = s;
          topListing = l;
        }
      });

      if (maxScore >= 100) {
        bestSuggestion = topListing;
      }
    }

    if (!rawQ) {
      return {
        filteredListings: ebayListings,
        detectedIdMatch: null,
        hasSearchQuery: false,
        suggestedMatch: bestSuggestion
      };
    }

    const detectedId = extractEbayId(rawQ);
    const normalizedQ = normalizeText(rawQ);
    const searchTokens = normalizedQ.split(' ').filter(t => t.length > 0);

    const scored = ebayListings.map(listing => {
      const listingTitle = normalizeText(listing.title);
      const listingSku = normalizeText(listing.sku);
      const listingId = String(listing.listing_id || '').trim();
      let score = 0;

      if (detectedId && listingId === detectedId) {
        score += 500;
      } else if (rawQ && listingId.includes(rawQ)) {
        score += 300;
      }

      if (itemSku && listingSku === itemSku) {
        score += 400;
      } else if (listingSku && normalizedQ && (listingSku.includes(normalizedQ) || normalizedQ.includes(listingSku))) {
        score += 200;
      }

      if (listingTitle.includes(normalizedQ)) {
        score += 150;
      }

      if (searchTokens.length > 0) {
        const matchedTokens = searchTokens.filter(token => listingTitle.includes(token));
        if (matchedTokens.length === searchTokens.length) {
          score += 100;
        } else if (matchedTokens.length > 0) {
          score += (matchedTokens.length / searchTokens.length) * 60;
        }
      }

      return { listing, score };
    });

    const matches = scored
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.listing);

    return {
      filteredListings: matches,
      detectedIdMatch: detectedId,
      hasSearchQuery: true,
      suggestedMatch: null
    };
  }, [ebayListings, ebaySearch, form.sku, item]);

  // Execute pairing action
  const executePair = async (listingOrId) => {
    if (handlePairEbayListing) {
      await handlePairEbayListing(listingOrId);
    } else {
      let id = '';
      let rate = null;
      if (typeof listingOrId === 'object' && listingOrId !== null) {
        id = listingOrId.listing_id;
        rate = listingOrId.promoted_rate;
        updateField('ebay_listing_id', id);
        updateField('platform', 'eBay');
        if (form.status === 'Available' || form.status === 'Draft') {
          updateField('status', 'Listed');
          updateField('date_listed', form.date_listed || new Date().toISOString().split('T')[0]);
        }
        if (listingOrId.price != null) updateField('current_list_price', Number(listingOrId.price).toFixed(2));
        if (listingOrId.sku && !form.sku) updateField('sku', listingOrId.sku);
      } else {
        id = String(listingOrId).trim();
        updateField('ebay_listing_id', id);
        updateField('platform', 'eBay');
        if (form.status === 'Available' || form.status === 'Draft') {
          updateField('status', 'Listed');
          updateField('date_listed', form.date_listed || new Date().toISOString().split('T')[0]);
        }
      }
      if (handleSyncWithEbay) await handleSyncWithEbay(id, rate);
    }
    setShowChangePicker(false);
  };

  if (item?.bundle_parent && !isSold) {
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
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
              <span className="text-[10.5px] uppercase text-slate-400 block">Bundle List Price</span>
              <strong className="font-mono text-slate-100">{lead.current_list_price ? fmtCurrency(lead.current_list_price) : '--'}</strong>
            </div>
            <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
              <span className="text-[10.5px] uppercase text-slate-400 block">This Item Cost</span>
              <strong className="font-mono text-blue-400">{fmtCurrency(item.true_total_cost)}</strong>
            </div>
            <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
              <span className="text-[10.5px] uppercase text-slate-400 block">Lead Cost</span>
              <strong className="font-mono text-blue-300">{fmtCurrency(lead.true_total_cost)}</strong>
            </div>
            <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
              <span className="text-[10.5px] uppercase text-slate-400 block">Combined Cost</span>
              <strong className="font-mono text-cyan-300">{fmtCurrency((Number(item.true_total_cost) || 0) + (Number(lead.true_total_cost) || 0))}</strong>
            </div>
          </div>
        </div>
        {isListingSection && <BundleTieCard item={item} onBundleUpdated={onBundleUpdated} />}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Compact Show Math toolbar (Hero Bar moved to EditModalSummaryBar) */}
      {(isPricingSection || (isListingSection && isSold)) && (
        <div className="flex items-center justify-end">
          <button
            type="button"
            onClick={() => setShowFormulas(!showFormulas)}
            className="text-xs font-semibold px-2.5 py-1.5 min-h-[36px] sm:min-h-0 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors flex items-center gap-1.5 cursor-pointer"
          >
            <Calculator className="w-3.5 h-3.5 text-amber-400" />
            <span>{showFormulas ? 'Hide Formulas' : 'Show Math'}</span>
            {showFormulas ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 2. MARKETPLACE CHANNEL & EBAY LISTING CONNECTION HUB (LISTING SECTION)    */}
      {/* ========================================================================= */}
      {isListingSection && !isSold && (
      <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-3 shadow-inner">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
              <ShoppingBag className="w-3.5 h-3.5" />
            </div>
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              {isSold ? 'Marketplace Channel & Completed Order Connection' : 'Marketplace Channel & Listing Connection'}
            </span>
          </div>

          {isEbaySynced && (
            <span className="text-[11px] font-mono text-emerald-400 font-bold bg-emerald-500/10 px-2.5 py-0.5 rounded-full border border-emerald-500/30 flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              eBay Item #{form.ebay_listing_id}
            </span>
          )}
        </div>

        {isSold ? (
          /* COMPLETED ORDER CONNECTION VIEW FOR SOLD ITEMS */
          <div className="p-3.5 rounded-xl bg-blue-950/20 border border-blue-500/30 space-y-3">
            <div className="flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
              <div className="flex items-center gap-3 min-w-0">
                {(form.ebay_image_url || form.image_url || item?.image_url) && (
                  <div className="w-12 h-12 rounded-lg bg-slate-950 border border-blue-500/30 overflow-hidden flex-shrink-0">
                    <img
                      src={form.ebay_image_url || form.image_url || item?.image_url}
                      alt="Listing thumbnail"
                      className="w-full h-full object-cover"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  </div>
                )}
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span className="text-xs font-bold text-slate-100">Verified Completed Sale & Order</span>
                    <span className="text-[10px] text-blue-300 font-semibold bg-blue-500/10 px-2 py-0.5 rounded border border-blue-500/20">
                      {isReconciled ? 'Reconciled from eBay' : 'Sold'}
                    </span>
                  </div>

                  <p className="text-xs text-slate-300 font-mono flex items-center gap-2.5 flex-wrap">
                    {orderId && (
                      <span>Order: <strong className="text-white font-bold">#{orderId}</strong></span>
                    )}
                    {buyerHandle && (
                      <span className="text-slate-400">Buyer: <strong className="text-cyan-300">@{buyerHandle}</strong></span>
                    )}
                    {form.ebay_listing_id && (
                      <span>Listing: <strong className="text-slate-200">#{form.ebay_listing_id}</strong></span>
                    )}
                  </p>

                  <div className="flex items-center gap-3 pt-0.5 text-[11px]">
                    {orderId && (
                      <a
                        href={`https://www.ebay.com/sh/fin/transactions?q=orderId:${orderId}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-cyan-400 hover:text-cyan-300 underline font-mono"
                      >
                        <ExternalLink className="w-3 h-3" /> View in eBay Seller Hub ↗
                      </a>
                    )}
                    {form.ebay_listing_id && (
                      <a
                        href={`https://www.ebay.com/itm/${form.ebay_listing_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-amber-400 hover:text-amber-300 underline font-mono"
                      >
                        <ExternalLink className="w-3 h-3" /> View listing on eBay.com ↗
                      </a>
                    )}
                    {onSwitchTab && (
                      <button
                        type="button"
                        data-testid="sold-view-jump-to-photos"
                        onClick={() => onSwitchTab('details')}
                        className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 underline cursor-pointer"
                      >
                        View Photos
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  disabled={syncingEbay}
                  onClick={() => handleSyncWithEbay && handleSyncWithEbay()}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-emerald-300 hover:text-white bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  title="Pull latest eBay order fees into Outpost"
                >
                  {syncingEbay ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  <span>{syncingEbay ? 'Pulling...' : 'Pull eBay fees'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => updateField('ebay_listing_id', '')}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-red-400 hover:bg-red-500/10 border border-slate-700 hover:border-red-500/20 transition-all flex items-center gap-1 cursor-pointer"
                  title="Unlink eBay Item ID"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  <span>Unlink</span>
                </button>
              </div>
            </div>

            {/* Lifecycle Dates & Realized Sale Price Row */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-800/80">
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1 flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-slate-400" />
                  <span>Date Listed</span>
                </label>
                <input
                  type="date"
                  value={form.date_listed || ''}
                  onChange={e => updateField('date_listed', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1 flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-slate-400" />
                  <span>Date Sold</span>
                </label>
                <input
                  type="date"
                  value={form.date_sold || ''}
                  onChange={e => updateField('date_sold', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-emerald-400 mb-1 flex items-center gap-1.5">
                  <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Realized Sale Price ($)</span>
                </label>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
                  <input
                    type="number"
                    step="0.01"
                    value={form.actual_sell_price || (actualGross ? actualGross.toFixed(2) : '')}
                    onChange={e => updateField('actual_sell_price', e.target.value)}
                    className="input-field text-xs pl-6 font-mono text-emerald-300 font-bold bg-slate-900 border-emerald-500/40"
                    placeholder="0.00"
                  />
                </div>
              </div>
            </div>
          </div>
        ) : isEbaySynced && !showChangePicker ? (
          /* CONNECTED VIEW FOR ACTIVE / UNSOLD ITEMS */
          <div className="p-3.5 rounded-xl bg-emerald-950/20 border border-emerald-500/30 space-y-3">
            <div className="flex items-center justify-between gap-4 flex-wrap sm:flex-nowrap">
              <div className="flex items-center gap-3 min-w-0">
                {(form.ebay_image_url || form.image_url || item?.image_url) && (
                  <div className="w-12 h-12 rounded-lg bg-slate-950 border border-emerald-500/30 overflow-hidden flex-shrink-0">
                    <img
                      src={form.ebay_image_url || form.image_url || item?.image_url}
                      alt="Listing thumbnail"
                      className="w-full h-full object-cover"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  </div>
                )}
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span className="text-xs font-bold text-emerald-300">Live eBay Store Listing Connected</span>
                    <span className="text-[10px] text-slate-400 font-mono">({form.status || 'Active'})</span>
                    {isRelistEligible && (
                  <button
                    ref={relistTriggerRef}
                    type="button"
                    disabled={relistPreviewLoading || relistExecuting}
                    onClick={handlePreviewRelist}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold text-amber-200 hover:text-white bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    title="Preview and relist this ended item on eBay via Inventory API"
                  >
                    {relistPreviewLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    <span>{relistPreviewLoading ? 'Checking...' : 'Relist on eBay'}</span>
                  </button>
                )}

                {!isSold && !String(form.ebay_offer_id || item?.ebay_offer_id || '').trim() && (
                      <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                        Seller Hub (Legacy)
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-300 font-mono flex items-center gap-2 flex-wrap">
                    <span>Listing ID: <strong className="text-white font-bold">#{form.ebay_listing_id}</strong></span>
                    {Number(form.ebay_promoted_rate) > 0 && (
                      <span className="text-amber-300 font-bold">• {form.ebay_promoted_rate}% Promoted Ad</span>
                    )}
                    {form.current_list_price && (
                      <span className="text-emerald-400 font-bold">• ${Number(form.current_list_price).toFixed(2)} Listed</span>
                    )}
                  </p>
                  <a
                    href={`https://www.ebay.com/itm/${form.ebay_listing_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-amber-400 hover:text-amber-300 underline pt-0.5"
                  >
                    <ExternalLink className="w-3 h-3" /> View live listing on eBay.com ↗
                  </a>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11px]">
                    <span className="text-slate-300">
                      Description:{' '}
                      <strong className={
                        descriptionSync?.status === 'differs'
                          ? 'text-amber-300'
                          : descriptionSync?.status === 'in_sync'
                            ? 'text-emerald-300'
                            : 'text-slate-400'
                      }>
                        {descriptionSync?.status === 'differs'
                          ? 'Differs from eBay'
                          : descriptionSync?.status === 'in_sync'
                            ? 'In sync'
                            : 'Not yet compared'}
                      </strong>
                    </span>
                    <span className="text-slate-300">
                      Item Specifics:{' '}
                      <strong className={
                        aspectsSync?.status === 'differs'
                          ? 'text-amber-300'
                          : aspectsSync?.status === 'in_sync'
                            ? 'text-emerald-300'
                            : 'text-slate-400'
                      }>
                        {aspectsSync?.status === 'differs'
                          ? 'Differs from eBay'
                          : aspectsSync?.status === 'in_sync'
                            ? 'Matches eBay'
                            : 'Not yet compared'}
                      </strong>
                    </span>
                    <span className="text-slate-300">
                      Condition Description:{' '}
                      <strong className={
                        conditionDescriptionSync?.status === 'differs'
                          ? 'text-amber-300'
                          : conditionDescriptionSync?.status === 'in_sync'
                            ? 'text-emerald-300'
                            : 'text-slate-400'
                      }>
                        {conditionDescriptionSync?.status === 'differs'
                          ? 'Differs from eBay'
                          : conditionDescriptionSync?.status === 'in_sync'
                            ? 'Matches eBay'
                            : 'Not yet compared'}
                      </strong>
                    </span>
                    {onReviewPush && (
                      <button
                        type="button"
                        onClick={onReviewPush}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-bold text-amber-200 hover:text-white bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 transition-colors cursor-pointer"
                      >
                        <ArrowUpRight className="w-3 h-3" />
                        <span>Review push</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
                {isRelistEligible && (
                  <button
                    ref={relistTriggerRef}
                    type="button"
                    disabled={relistPreviewLoading || relistExecuting}
                    onClick={handlePreviewRelist}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold text-amber-200 hover:text-white bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    title="Preview and relist this ended item on eBay via Inventory API"
                  >
                    {relistPreviewLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    <span>{relistPreviewLoading ? 'Checking...' : 'Relist on eBay'}</span>
                  </button>
                )}

                {!isSold && !String(form.ebay_offer_id || item?.ebay_offer_id || '').trim() && (
                  <button
                    ref={migrateTriggerRef}
                    type="button"
                    disabled={migratePreviewLoading || migrateExecuting}
                    onClick={handlePreviewMigration}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold text-amber-200 hover:text-white bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    title="Preview and migrate this Seller Hub listing to eBay Sell Inventory API"
                  >
                    {migratePreviewLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpRight className="w-3.5 h-3.5" />}
                    <span>{migratePreviewLoading ? 'Checking...' : 'Migrate to Inventory API'}</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={syncingEbay}
                  onClick={() => handleSyncWithEbay && handleSyncWithEbay()}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-emerald-300 hover:text-white bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 transition-all flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  title="Preview and pull live eBay fields into Outpost"
                >
                  {syncingEbay ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  <span>{syncingEbay ? 'Pulling...' : 'Pull from eBay'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowChangePicker(true)}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-amber-400 hover:text-white bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 transition-all flex items-center gap-1 cursor-pointer"
                  title="Change or re-pair eBay listing"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                  <span>Change</span>
                </button>

                <button
                  type="button"
                  onClick={() => updateField('ebay_listing_id', '')}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-red-400 hover:bg-red-500/10 border border-slate-700 hover:border-red-500/20 transition-all flex items-center gap-1 cursor-pointer"
                  title="Unlink eBay Item ID"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  <span>Unlink</span>
                </button>
              </div>
            </div>

            {relistMsg && (
              <div
                role="status"
                className={`p-2.5 rounded-lg border text-xs flex items-start justify-between gap-2 ${
                  relistMsg.type === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                }`}
              >
                <span className="break-words">{relistMsg.text}</span>
                <button
                  type="button"
                  onClick={() => setRelistMsg(null)}
                  className="text-slate-400 hover:text-white flex-shrink-0 cursor-pointer"
                  aria-label="Dismiss relist message"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {relistPreview && (
              <div className="p-3 rounded-xl bg-slate-900/90 border border-amber-500/40 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                      <span>Confirm eBay Inventory API Relist</span>
                    </div>
                    <p className="text-[11px] text-slate-300">
                      Old Listing <span className="font-mono text-white">#{relistPreview.old_ebay_listing_id || 'none'}</span>
                      {' | '}SKU <span className="font-mono text-amber-300">{relistPreview.ebay_inventory_sku || relistPreview.sku}</span>
                      {' | '}Offer <span className="font-mono text-slate-200">{relistPreview.ebay_offer_id}</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={relistExecuting}
                    onClick={() => {
                      setRelistPreview(null);
                      setTimeout(() => relistTriggerRef.current?.focus?.(), 10);
                    }}
                    className="text-slate-400 hover:text-white cursor-pointer"
                    aria-label="Close relist preview"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {relistPreview.planned_quantity_bump && (
                  <p className="text-[11px] text-amber-300">
                    Quantity will bump from 0 to {relistPreview.planned_quantity} before publishing.
                  </p>
                )}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={relistExecuting}
                    onClick={() => setRelistPreview(null)}
                    className="px-3 py-1.5 rounded-lg text-xs text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={relistExecuting}
                    onClick={handleExecuteRelist}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  >
                    {relistExecuting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                    <span>{relistExecuting ? 'Relisting...' : 'Confirm Relist'}</span>
                  </button>
                </div>
              </div>
            )}

            {migrateMsg && (
              <div
                role="status"
                className={`p-2.5 rounded-lg border text-xs flex items-start justify-between gap-2 ${
                  migrateMsg.type === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                }`}
              >
                <span className="break-words">{migrateMsg.text}</span>
                <button
                  type="button"
                  onClick={() => setMigrateMsg(null)}
                  className="text-slate-400 hover:text-white flex-shrink-0 cursor-pointer"
                  aria-label="Dismiss migration message"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {migratePreview && (
              <div className="p-3 rounded-xl bg-slate-900/90 border border-amber-500/40 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                      <span>
                        {migratePreview.action === 'adopt_existing_offer'
                          ? 'Link Existing eBay Inventory Offer'
                          : 'Confirm Migration to eBay Inventory API'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-300">
                      Listing <span className="font-mono text-white">#{migratePreview.ebay_listing_id}</span>
                      {migratePreview.sku ? <> | SKU <span className="font-mono text-amber-300">{migratePreview.sku}</span></> : null}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={migrateExecuting}
                    onClick={() => {
                      setMigratePreview(null);
                      setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
                    }}
                    className="text-slate-400 hover:text-white cursor-pointer"
                    aria-label="Close migration preview"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {migratePreview.live_listing?.live && (
                  <div className="text-[11px] text-slate-200 bg-slate-950/70 border border-slate-800 rounded-lg p-2 space-y-0.5">
                    <div className="font-semibold text-white break-words">{migratePreview.live_listing.title}</div>
                    <div className="text-slate-300 font-mono">
                      Status: {migratePreview.live_listing.status}
                      {migratePreview.live_listing.price != null ? ` | Price: $${Number(migratePreview.live_listing.price).toFixed(2)}` : ''}
                    </div>
                  </div>
                )}

                {Array.isArray(migratePreview.warnings) && migratePreview.warnings.length > 0 && (
                  <ul className="space-y-1 text-[11px] text-amber-200/90 list-disc pl-4">
                    {migratePreview.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={migrateExecuting}
                    onClick={() => {
                      setMigratePreview(null);
                      setTimeout(() => migrateTriggerRef.current?.focus?.(), 10);
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={migrateExecuting}
                    onClick={handleConfirmMigration}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {migrateExecuting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{migrateExecuting ? 'Migrating...' : 'Confirm Migration'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Quick Listing Attributes Controls */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-800">
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Sales Platform</label>
                <select
                  value={form.platform || 'eBay'}
                  onChange={e => onPlatformChange ? onPlatformChange(e.target.value) : updateField('platform', e.target.value)}
                  className="input-field text-xs text-amber-300 bg-slate-900 border-slate-700 font-semibold"
                >
                  {allPlatforms.map(p => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Inventory Status</label>
                <select
                  value={form.status}
                  onChange={e => updateField('status', e.target.value)}
                  className="input-field text-xs text-white bg-slate-900 border-slate-700 font-semibold"
                >
                  {ALL_STATUSES.map(s => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Listing Format</label>
                <select
                  value={form.listing_format || 'Fixed Price'}
                  onChange={e => updateField('listing_format', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                >
                  {LISTING_FORMATS.map(f => (
                    <option key={f} value={f}>{f}</option>
                  ))}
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
          /* PAIRING WORKFLOW HUB (UNPAIRED OR CHANGE MODE) */
          <div className="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs text-slate-300 font-semibold">
                  {isEbaySynced ? 'Change Paired eBay Listing' : 'Pair with Active eBay Listing'}
                </span>
                {isEbaySynced && (
                  <button
                    type="button"
                    onClick={() => setShowChangePicker(false)}
                    className="text-[11px] text-slate-400 hover:text-white underline ml-2 cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>

              {/* Mode Switcher */}
              <div className="p-0.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center text-xs">
                <button
                  type="button"
                  onClick={() => setPairingMode('browse')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-all cursor-pointer ${
                    pairingMode === 'browse'
                      ? 'bg-amber-500 text-slate-950 font-bold shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Browse Store ({ebayListings.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPairingMode('manual')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-all cursor-pointer ${
                    pairingMode === 'manual'
                      ? 'bg-amber-500 text-slate-950 font-bold shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Enter ID / URL
                </button>
              </div>
            </div>

            {/* MODE A: BROWSE ACTIVE STORE LISTINGS */}
            {pairingMode === 'browse' && (
              <div className="space-y-3">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={ebaySearch}
                      onChange={(e) => setEbaySearch && setEbaySearch(e.target.value)}
                      placeholder="Search active store listings by Title, SKU, or 12-digit Item ID..."
                      className="w-full pl-8 pr-8 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
                    />
                    {ebaySearch && (
                      <button
                        type="button"
                        onClick={() => setEbaySearch && setEbaySearch('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white p-0.5"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={loadingEbayListings}
                    onClick={() => fetchActiveListings && fetchActiveListings(true)}
                    className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white hover:border-slate-700 transition-all flex items-center gap-1 text-xs cursor-pointer disabled:opacity-50"
                    title="Refresh store listings from eBay"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingEbayListings ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                {loadingEbayListings ? (
                  <div className="py-8 text-center space-y-2">
                    <Loader2 className="w-6 h-6 text-amber-400 animate-spin mx-auto" />
                    <p className="text-xs text-slate-400">Loading active listings from your eBay store...</p>
                  </div>
                ) : (
                  <>
                    {/* Auto-suggested Match Card */}
                    {suggestedMatch && !hasSearchQuery && (
                      <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-amber-300 flex items-center gap-1.5">
                            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                            Suggested Match from eBay Store
                          </span>
                          <span className="text-[10px] text-amber-400/80 font-mono">Matched by SKU / Title</span>
                        </div>
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="text-xs text-white font-semibold truncate">{suggestedMatch.title}</p>
                            <p className="text-[11px] text-slate-400 font-mono">
                              ID: #{suggestedMatch.listing_id} {suggestedMatch.sku && `• SKU: ${suggestedMatch.sku}`} • ${Number(suggestedMatch.price).toFixed(2)}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={syncingEbay}
                            onClick={() => executePair(suggestedMatch)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all flex items-center gap-1.5 flex-shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            <Link2 className="w-3.5 h-3.5" />
                            <span>Pair This Match</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Listings Display */}
                    {(filteredListings.length > 0 || ebayListings.length > 0) && (
                      <div className="space-y-1.5">
                        <div className="max-h-60 overflow-y-auto space-y-2 pr-1 scrollbar-thin scrollbar-thumb-slate-800">
                          {(hasSearchQuery && filteredListings.length > 0 ? filteredListings : ebayListings)
                            .slice(0, 50)
                            .map(l => (
                              <div
                                key={l.listing_id || l.sku}
                                className="p-2.5 rounded-xl bg-slate-900/90 hover:bg-slate-850 border border-slate-800 hover:border-slate-700 transition-all flex items-center justify-between gap-3 text-xs"
                              >
                                <div className="w-10 h-10 rounded-lg bg-slate-950 border border-slate-800 flex-shrink-0 overflow-hidden flex items-center justify-center">
                                  {l.image_url ? (
                                    <img
                                      src={l.image_url}
                                      alt={l.title}
                                      className="w-full h-full object-cover"
                                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                    />
                                  ) : (
                                    <ShoppingBag className="w-4 h-4 text-slate-600" />
                                  )}
                                </div>

                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <p className="font-semibold text-slate-100 truncate">{l.title}</p>
                                  <div className="flex items-center gap-2 text-[11px] text-slate-400 font-mono flex-wrap">
                                    <span>#{l.listing_id}</span>
                                    {l.sku && <span>SKU: {l.sku}</span>}
                                    {l.price != null && (
                                      <span className="text-emerald-400 font-bold">${Number(l.price).toFixed(2)}</span>
                                    )}
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  disabled={syncingEbay}
                                  onClick={() => executePair(l)}
                                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all flex items-center gap-1 flex-shrink-0 cursor-pointer disabled:opacity-50"
                                >
                                  <Link2 className="w-3.5 h-3.5" />
                                  <span>Pair</span>
                                </button>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* MODE B: MANUAL ITEM ID OR URL ENTRY */}
            {pairingMode === 'manual' && (
              <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
                <div className="space-y-1">
                  <label className="text-xs text-slate-200 font-semibold flex items-center gap-1.5">
                    <Zap className="w-3.5 h-3.5 text-amber-400" />
                    Enter 12-Digit eBay Item ID or Listing URL
                  </label>
                  <p className="text-[11px] text-slate-400">
                    Paste the 12-digit numeric Item ID (e.g. <span className="font-mono text-slate-300">196351234567</span>) or the full eBay listing URL.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    value={manualInput}
                    onChange={(e) => {
                      setManualInput(e.target.value);
                      setManualError('');
                    }}
                    placeholder="e.g. 196351234567 or https://www.ebay.com/itm/196351234567..."
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-500 font-mono"
                  />
                  <button
                    type="button"
                    disabled={syncingEbay || isPairingManual || !manualInput.trim()}
                    onClick={async () => {
                      const cleanId = extractEbayId(manualInput);
                      if (!cleanId) {
                        setManualError('Please enter a valid 12-digit eBay Item ID or paste an eBay item URL.');
                        return;
                      }
                      setIsPairingManual(true);
                      setManualError('');
                      try {
                        await executePair(cleanId);
                        setManualInput('');
                      } catch (e) {
                        setManualError(e.message || 'Failed to pair with eBay listing ID.');
                      } finally {
                        setIsPairingManual(false);
                      }
                    }}
                    className="px-4 py-2 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all flex items-center gap-1.5 flex-shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {syncingEbay || isPairingManual ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Zap className="w-3.5 h-3.5" />
                    )}
                    <span>Pair & Fetch Live Data</span>
                  </button>
                </div>

                {manualError && (
                  <p className="text-xs text-red-400 flex items-center gap-1">
                    <Info className="w-3.5 h-3.5 flex-shrink-0" />
                    <span>{manualError}</span>
                  </p>
                )}
              </div>
            )}

            {/* Manual Listing Controls Row */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-800">
              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Sales Platform</label>
                <select
                  value={form.platform || 'eBay'}
                  onChange={e => onPlatformChange ? onPlatformChange(e.target.value) : updateField('platform', e.target.value)}
                  className="input-field text-xs text-amber-300 bg-slate-900 border-slate-700 font-semibold"
                >
                  {allPlatforms.map(p => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Inventory Status</label>
                <select
                  value={form.status}
                  onChange={e => updateField('status', e.target.value)}
                  className="input-field text-xs text-white bg-slate-900 border-slate-700 font-semibold"
                >
                  {ALL_STATUSES.map(s => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">Listing Format</label>
                <select
                  value={form.listing_format || 'Fixed Price'}
                  onChange={e => updateField('listing_format', e.target.value)}
                  className="input-field text-xs text-slate-200 bg-slate-900 border-slate-700"
                >
                  {LISTING_FORMATS.map(f => (
                    <option key={f} value={f}>{f}</option>
                  ))}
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
      </div>
      )}

      {/* 2b. BUNDLED / TIED INVENTORY ITEMS (LISTING SECTION)                       */}
      {isListingSection && <BundleTieCard item={item} onBundleUpdated={onBundleUpdated} />}

      {/* 2c. CROSS-PLATFORM LISTING BUILDER (LISTING SECTION)                       */}
      {isListingSection && (
        <div className="space-y-4">
          {item?.id && <PlatformListingsCard itemId={item.id} />}
          {listingCopySlot}
        </div>
      )}

      {/* ========================================================================= */}
      {/* 3. READ-ONLY PRICE SNAPSHOT (PRICING SECTION - EDITS LIVE ON LISTING TAB) */}
      {/* ========================================================================= */}
      {isPricingSection && !isSold && (
        <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-3" data-testid="pricing-readonly-snapshot">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-emerald-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Price Summary (Read-Only)
              </span>
            </div>
            {onSwitchTab && (
              <button
                type="button"
                onClick={() => onSwitchTab('listing')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35 cursor-pointer"
              >
                <span>Edit Price &amp; Comps on Listing tab</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono">
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
              <span className="block text-[10px] font-sans uppercase text-slate-400">Listing Price</span>
              <strong className="text-emerald-300 font-black">{sellPrice > 0 ? fmtCurrency(sellPrice) : '--'}</strong>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
              <span className="block text-[10px] font-sans uppercase text-slate-400">Break-Even Floor</span>
              <strong className="text-cyan-300 font-bold">{breakEvenFloor > 0 ? fmtCurrency(breakEvenFloor) : '--'}</strong>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
              <span className="block text-[10px] font-sans uppercase text-slate-400">Safety Spread</span>
              <strong className={floorSpread != null && floorSpread < 0 ? 'text-rose-400 font-bold' : 'text-emerald-300 font-bold'}>
                {floorSpread != null ? `${floorSpread >= 0 ? '+' : '-'}${fmtCurrency(Math.abs(floorSpread))}` : '--'}
              </strong>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
              <span className="block text-[10px] font-sans uppercase text-slate-400">Landed COGS</span>
              <strong className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</strong>
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-950/70 border border-amber-500/30 flex flex-wrap items-baseline justify-between gap-2" data-testid="financials-suggested-snapshot">
            <div className="flex items-baseline gap-2">
              <span className="text-[10px] font-sans font-bold uppercase text-amber-300">Suggested Price</span>
              <strong className="text-sm font-mono font-black text-amber-300">
                {singleSuggested.price > 0 ? fmtCurrency(singleSuggested.price) : '--'}
              </strong>
            </div>
            <span className="text-[11px] text-slate-300">{singleSuggested.basis}</span>
          </div>
          <p className="text-[11px] text-slate-400">
            Price controls, suggested price, shipping assumptions, and market comps moved to the merged Listing tab so no field is editable in two places.
          </p>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 4. THE FOUR IN-DEPTH FINANCIAL PILLARS                                    */}
      {/* ========================================================================= */}

      {/* PILLAR 1: NET PROFIT & WATERFALL BREAKDOWN (Listing/Sale when Sold, Pricing when Unsold) */}
      {((isPricingSection && !isSold) || (isListingSection && isSold)) && (
      <div className="p-4 rounded-2xl bg-slate-900/80 border border-emerald-500/30 space-y-3.5 shadow-md">
        <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
              <DollarSign className="w-4 h-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-emerald-300 uppercase tracking-wider block">
                {isSold ? 'Pillar 1: Completed Sale & Fee Ledger' : 'Pillar 1: Net Profit & Margin Breakdown'}
              </span>
              <span className="text-[10.5px] text-slate-400">
                {isSold ? 'Actual accounting waterfall from buyer checkout to bank payout' : 'End-to-end accounting waterfall from buyer checkout to bank payout'}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2 font-mono text-xs">
            <span className="text-slate-400">Gross: <strong className="text-slate-200">{fmtCurrency(isSold ? actualTotalGross : liveFees?.grossRevenue)}</strong></span>
            <span>→</span>
            <span className="text-slate-400">Proceeds: <strong className="text-slate-200">{fmtCurrency(isSold ? actualNetProceeds : liveFees?.netProceeds)}</strong></span>
            <span>→</span>
            <span className="text-emerald-400 font-bold">Profit: {fmtCurrency(isSold ? actualNetProfit : liveFees?.netProfit)}</span>
          </div>
        </div>

        {/* Step-by-Step Accounting Waterfall Table */}
        <div className="rounded-xl overflow-hidden border border-slate-800 bg-slate-950/60 text-xs">
          <div className="grid grid-cols-12 px-3 py-2 bg-slate-950 font-semibold text-slate-400 border-b border-slate-800 text-[11px]">
            <span className="col-span-7 sm:col-span-6">Financial Line Item</span>
            <span className="hidden sm:block sm:col-span-3 text-right">Calculation Basis</span>
            <span className="col-span-5 sm:col-span-3 text-right">Amount</span>
          </div>

          <div className="divide-y divide-slate-800/60">
            {/* 1. Item List / Sale Price */}
            <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
              <span className="col-span-7 sm:col-span-6 text-slate-200 font-medium flex items-center gap-1.5 truncate">
                <span className="text-emerald-400 font-bold">+</span> {isSold ? 'Sale Price' : 'Item Sale / List Price'}
              </span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">
                {isSold
                  ? (showListingBasis
                    ? `Listed at ${fmtCurrency(listingPriceAtSale)}${salePriceSource === 'ebay_order' ? ' (eBay order)' : ''}`
                    : (salePriceSource === 'ebay_order' ? 'eBay order' : 'Final sale price'))
                  : 'Asking Price'}
              </span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono font-bold text-slate-100">{fmtCurrency(isSold ? actualGross : sellPrice)}</span>
            </div>

            {/* 2. Buyer Paid Shipping */}
            <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
              <span className="col-span-7 sm:col-span-6 text-slate-200 font-medium flex items-center gap-1.5 truncate">
                <span className="text-emerald-400 font-bold">+</span> Buyer Shipping Inflow
              </span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">
                {isSold ? (actualBuyerShipping > 0 ? 'Charged to Buyer' : 'Free Shipping') : (isFreeShipping ? 'Free Shipping' : 'Charged to Buyer')}
              </span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono font-semibold text-sky-300">
                {isSold ? (actualBuyerShipping > 0 ? `+${fmtCurrency(actualBuyerShipping)}` : '$0.00') : (isFreeShipping ? '$0.00' : `+${fmtCurrency(shippingCharged)}`)}
              </span>
            </div>

            {/* Subtotal: Gross Inflow */}
            <div className="grid grid-cols-12 px-3 py-1.5 items-center bg-slate-900/50 font-semibold text-[11px]">
              <span className="col-span-7 sm:col-span-6 text-slate-300 uppercase tracking-wider truncate">Total Gross Revenue Collected</span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-500 font-mono">{isSold ? 'Sold + Buyer Ship' : 'List + Buyer Ship'}</span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono font-bold text-white">{fmtCurrency(isSold ? actualTotalGross : liveFees?.grossRevenue)}</span>
            </div>

            {/* 3. Marketplace Final Value Fee */}
            <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
              <span className="col-span-7 sm:col-span-6 text-slate-300 flex items-center gap-1.5 truncate">
                <span className="text-red-400 font-bold">-</span> eBay Final Value Fee (FVF)
              </span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">
                {isSold ? (isReconciled ? 'Reconciled from eBay' : `${(platformFeePct * 100).toFixed(2)}% on gross`) : `${(platformFeePct * 100).toFixed(2)}% on gross`}
              </span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono text-red-300">
                -{fmtCurrency(isSold ? actualFvf : liveFees?.finalValueFee)}
              </span>
            </div>

            {/* 4. Marketplace Flat Order Fee */}
            {!isSold && (
              <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
                <span className="col-span-7 sm:col-span-6 text-slate-300 flex items-center gap-1.5 truncate">
                  <span className="text-red-400 font-bold">-</span> eBay Flat Order Fee
                </span>
                <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">Per-order transaction</span>
                <span className="col-span-5 sm:col-span-3 text-right font-mono text-red-300">
                  -{fmtCurrency(platformFlatFee)}
                </span>
              </div>
            )}

            {/* 5. Promoted Listing Ad Fee */}
            {((isSold && actualPromotedFee > 0) || (!isSold && promotedRate > 0)) && (
              <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30 bg-amber-950/10">
                <span className="col-span-7 sm:col-span-6 text-amber-300 flex items-center gap-1.5 truncate">
                  <span className="text-red-400 font-bold">-</span> Promoted Listings Ad Fee
                </span>
                <span className="hidden sm:block sm:col-span-3 text-right text-amber-400/80 font-mono text-[11px]">
                  {isSold ? (isReconciled ? 'Actual eBay ad fee' : `${promotedRate}% of item price`) : `${promotedRate}% of item price`}
                </span>
                <span className="col-span-5 sm:col-span-3 text-right font-mono text-red-300">
                  -{fmtCurrency(isSold ? actualPromotedFee : liveFees?.promotedFee)}
                </span>
              </div>
            )}

            {/* 5b. Payment Processing / Other Transaction Fees */}
            {isSold && actualPaymentProcessingFee > 0 && (
              <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
                <span className="col-span-7 sm:col-span-6 text-slate-300 flex items-center gap-1.5 truncate">
                  <span className="text-red-400 font-bold">-</span> Payment Processing / Other Fees
                </span>
                <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">
                  {isReconciled ? 'Reconciled from eBay' : 'Transaction fee'}
                </span>
                <span className="col-span-5 sm:col-span-3 text-right font-mono text-red-300">
                  -{fmtCurrency(actualPaymentProcessingFee)}
                </span>
              </div>
            )}

            {/* 6. Outbound Shipping Label Cost */}
            <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30">
              <span className="col-span-7 sm:col-span-6 text-slate-300 flex items-center gap-1.5 truncate">
                <span className="text-red-400 font-bold">-</span> Outbound Shipping Label (Seller Cost)
              </span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-400 font-mono text-[11px]">
                {isSold ? (isReconciled ? 'eBay shipping label' : 'Actual label expense') : 'Est. label expense'}
              </span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono text-red-300">
                -{fmtCurrency(isSold ? actualShippingLabel : estShippingCost)}
              </span>
            </div>

            {/* Subtotal: Net Proceeds */}
            <div className="grid grid-cols-12 px-3 py-1.5 items-center bg-slate-900/50 font-semibold text-[11px]">
              <span className="col-span-7 sm:col-span-6 text-slate-300 uppercase tracking-wider truncate">Net Payout Proceeds</span>
              <span className="hidden sm:block sm:col-span-3 text-right text-slate-500 font-mono">Gross - Fees - Shipping</span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono font-bold text-cyan-300">{fmtCurrency(isSold ? actualNetProceeds : liveFees?.netProceeds)}</span>
            </div>

            {/* 7. Landed Cost (COGS) */}
            <div className="grid grid-cols-12 px-3 py-2 items-center hover:bg-slate-900/30 bg-blue-950/10">
              <span className="col-span-7 sm:col-span-6 text-blue-300 font-semibold flex items-center gap-1.5 truncate">
                <span className="text-red-400 font-bold">-</span> Landed Cost of Goods Sold (COGS)
              </span>
              <span className="hidden sm:block sm:col-span-3 text-right text-blue-400/80 font-mono text-[11px]">Pillar 2 Cost</span>
              <span className="col-span-5 sm:col-span-3 text-right font-mono font-bold text-red-300">
                -{fmtCurrency(landedCost)}
              </span>
            </div>

            {/* Final Bottom Line */}
            <div className="grid grid-cols-12 px-3 py-2.5 items-center bg-emerald-950/30 border-t border-emerald-500/30 font-bold">
              <div className="col-span-7 sm:col-span-6">
                <span className="text-emerald-300 uppercase tracking-wider text-xs block">Bottom-Line Net Profit</span>
                <span className="text-[10px] text-slate-400 font-normal">Take-home profit after all expenses</span>
                <span className="block sm:hidden text-[10px] text-slate-300 font-mono mt-0.5">
                  {formatPercent(isSold ? actualMarginPct : liveFees?.marginPct, 1)} Margin · {formatPercent(isSold ? actualRoiPct : liveFees?.roiPct, 1)} ROI
                </span>
              </div>
              <div className="hidden sm:block sm:col-span-3 text-right text-[11px] text-slate-300 font-mono">
                {formatPercent(isSold ? actualMarginPct : liveFees?.marginPct, 1)} Margin · {formatPercent(isSold ? actualRoiPct : liveFees?.roiPct, 1)} ROI
              </div>
              <div className="col-span-5 sm:col-span-3 text-right">
                <span className={`text-base font-black font-mono ${
                  (isSold ? actualNetProfit : (liveFees?.netProfit ?? 0)) >= 0 ? 'text-emerald-400' : 'text-red-400'
                }`}>
                  {(isSold ? actualNetProfit : (liveFees?.netProfit ?? 0)) >= 0 ? `+${fmtCurrency(isSold ? actualNetProfit : liveFees?.netProfit)}` : fmtCurrency(isSold ? actualNetProfit : liveFees?.netProfit)}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* PILLAR 2: LANDED COST & ACQUISITION BREAKDOWN (PRICING SECTION) */}
      {isPricingSection && (
      <div className="p-4 rounded-2xl bg-slate-900/80 border border-blue-500/30 space-y-3.5 shadow-md">
        <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
              <Receipt className="w-4 h-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-blue-300 uppercase tracking-wider block">
                Pillar 2: Landed Cost (COGS) Breakdown
              </span>
              <span className="text-[10.5px] text-slate-400">
                Fully absorbed purchase acquisition cost per unit from invoice
              </span>
            </div>
          </div>
          <div className="text-right">
            <span className="text-xs font-bold text-slate-400 block">Total Landed Cost</span>
            <span className="text-base font-black text-blue-400 font-mono">{fmtCurrency(landedCost)}</span>
          </div>
        </div>

        {acquisitionSlot}

        {/* Landed Cost Formula Bar */}
        <div className="p-3 rounded-xl bg-slate-950/90 border border-blue-500/20 text-xs flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 flex-wrap text-slate-300 font-mono">
            <span className="text-slate-400 font-sans font-bold">Landed Cost =</span>
            <span>{fmtCurrency(basePrice)} (Base)</span>
            <span className="text-blue-400">+{fmtCurrency(proratedShipping)} (Ship)</span>
            <span className="text-blue-400">+{fmtCurrency(proratedTax)} (Tax)</span>
            {proratedDiscount > 0 && <span className="text-emerald-400">-{fmtCurrency(proratedDiscount)} (Disc)</span>}
            <span className="text-slate-400">=</span>
            <strong className="text-blue-400 font-bold">{fmtCurrency(landedCost)}</strong>
          </div>

          <div className="flex items-center gap-2 text-[11px] text-slate-400">
            {item?.invoice_ref && (
              <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 font-mono">
                Invoice #{item.invoice_ref}
              </span>
            )}
            {form.purchase_date && (
              <span className="text-slate-400">Acquired: {form.purchase_date.slice(0, 10)}</span>
            )}
          </div>
        </div>
      </div>
      )}

      {/* PILLAR 3: FLOOR COST & BREAK-EVEN SAFETY SPREAD (PRICING SECTION, ONLY WHEN NOT SOLD) */}
      {isPricingSection && !isSold && (
        <div className="p-4 rounded-2xl bg-slate-900/80 border border-cyan-500/30 space-y-3.5 shadow-md">
          <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400">
                <ShieldAlert className="w-4 h-4" />
              </div>
              <div>
                <span className="text-xs font-bold text-cyan-300 uppercase tracking-wider block">
                  Pillar 3: Floor Cost (Break-Even Price) & Safety Buffer
                </span>
                <span className="text-[10.5px] text-slate-400">
                  Absolute minimum list price to guarantee $0.00 loss after all fees and shipping
                </span>
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs font-bold text-slate-400 block">Break-Even Floor</span>
              <span className="text-base font-black text-cyan-400 font-mono">{fmtCurrency(breakEvenFloor)}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            {/* Floor Equation Variables */}
            <div className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
              <span className="text-[11px] font-bold text-slate-300 block uppercase tracking-wider">
                Break-Even Math Breakdown:
              </span>
              <div className="space-y-1.5 text-slate-400 font-mono text-[11px]">
                <div className="flex justify-between">
                  <span>1. Fixed Cash Burden:</span>
                  <span className="text-slate-200">
                    {fmtCurrency(landedCost)} (COGS) + {fmtCurrency(estShippingCost)} (Label) + {fmtCurrency(platformFlatFee)} (Flat)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>2. Fee Retention Divisor:</span>
                  <span className="text-slate-200">
                    1 - {(platformFeePct * 100).toFixed(1)}% (FVF) - {promotedRate}% (Ad) = {((1 - platformFeePct - (promotedRate / 100)) * 100).toFixed(2)}%
                  </span>
                </div>
                <div className="pt-1 border-t border-slate-800 flex justify-between font-bold text-cyan-300">
                  <span>Floor Formula:</span>
                  <span>(Burden - Shipping Kept) / Retention Rate</span>
                </div>
              </div>
            </div>

            {/* Safety Buffer vs Current List Price */}
            <div className={`p-3.5 rounded-xl border space-y-2 flex flex-col justify-between ${
              floorSpread != null && floorSpread >= 0
                ? 'bg-emerald-950/20 border-emerald-500/30'
                : 'bg-red-950/20 border-red-500/30'
            }`}>
              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider block text-slate-300">
                  Safety Spread Over Floor:
                </span>
                <div className="flex items-center gap-2 mt-1">
                  <span className={`text-xl font-black font-mono ${
                    floorSpread != null && floorSpread >= 0 ? 'text-emerald-400' : 'text-red-400'
                  }`}>
                    {floorSpread != null
                      ? floorSpread >= 0 ? `+${fmtCurrency(floorSpread)}` : `-${fmtCurrency(Math.abs(floorSpread))}`
                      : '--'}
                  </span>
                  {floorSpreadPct != null && (
                    <span className={`text-xs font-bold px-2 py-0.5 rounded ${
                      floorSpread >= 0 ? 'bg-emerald-500/20 text-emerald-300' : 'bg-red-500/20 text-red-300'
                    }`}>
                      {floorSpread >= 0 ? `+${(floorSpreadPct * 100).toFixed(1)}% Buffer` : 'Below Floor Risk!'}
                    </span>
                  )}
                </div>
              </div>

              <p className="text-[10.5px] text-slate-400">
                {floorSpread != null && floorSpread >= 0
                  ? `You have a healthy ${fmtCurrency(floorSpread)} cushion before this listing enters negative return territory.`
                  : 'Listing price is currently below total cost burden. Adjust list price upward to avoid taking a loss.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Pillar 4 (Suggested Price & Comps) consolidated into the merged Listing tab Price section */}

      {/* CHANNEL ROUTING & LOCAL PROFIT ARBITRAGE CARD (LISTING SECTION) */}
      {isListingSection && !isSold && channelEconomics && (
        <div className="p-4 rounded-2xl bg-slate-900/80 border border-blue-500/30 space-y-3.5 shadow-md">
          <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
                <ShoppingBag className="w-4 h-4" />
              </div>
              <div>
                <span className="text-xs font-bold text-blue-300 uppercase tracking-wider block">
                  Channel Routing &amp; Profit Comparison
                </span>
                <span className="text-[10.5px] text-slate-400">
                  Shipped eBay vs. zero-fee Facebook Marketplace / Local Pickup arbitrage
                </span>
              </div>
            </div>
            <div className="text-right">
              <span className="text-[10px] uppercase font-bold text-slate-400 block tracking-wider">Top Recommendation</span>
              <span className={`text-xs font-black px-2.5 py-0.5 rounded-full border ${
                channelEconomics.recommended_channel.includes('Facebook')
                  ? 'bg-blue-500/20 text-blue-300 border-blue-500/40'
                  : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              }`}>
                {channelEconomics.recommended_channel}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            {/* Channel 1: eBay Shipped */}
            <div className="p-3.5 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-200 flex items-center gap-1.5">
                  <Tag className="w-3.5 h-3.5 text-amber-400" />
                  eBay (Shipped)
                </span>
                <span className="font-mono font-bold text-slate-300">
                  {fmtCurrency(channelEconomics.ebay.gross_revenue)}
                </span>
              </div>
              <div className="space-y-1 text-[11px] font-mono text-slate-400">
                <div className="flex justify-between">
                  <span>Marketplace Fees:</span>
                  <span className="text-red-400">-{fmtCurrency(channelEconomics.ebay.platform_fees)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Outbound Label:</span>
                  <span className="text-red-400">-{fmtCurrency(channelEconomics.ebay.shipping_cost)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Landed COGS:</span>
                  <span className="text-blue-400">-{fmtCurrency(channelEconomics.cogs)}</span>
                </div>
                <div className="pt-1 border-t border-slate-800 flex justify-between font-bold text-slate-200">
                  <span>Net Profit:</span>
                  <span className={channelEconomics.ebay.net_profit >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {channelEconomics.ebay.net_profit >= 0 ? `+${fmtCurrency(channelEconomics.ebay.net_profit)}` : fmtCurrency(channelEconomics.ebay.net_profit)}
                    <span className="text-[10px] text-slate-400 font-normal ml-1">
                      ({formatPercent(channelEconomics.ebay.margin_pct, 1)})
                    </span>
                  </span>
                </div>
              </div>
            </div>

            {/* Channel 2: Facebook Marketplace / Local Pickup */}
            <div className="p-3.5 rounded-xl bg-slate-950/70 border border-blue-500/20 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-bold text-blue-300 flex items-center gap-1.5">
                  <ShoppingBag className="w-3.5 h-3.5 text-blue-400" />
                  Facebook / Local Pickup
                </span>
                <span className="font-mono font-bold text-emerald-400">
                  {fmtCurrency(channelEconomics.local.gross_revenue)}
                </span>
              </div>
              <div className="space-y-1 text-[11px] font-mono text-slate-400">
                <div className="flex justify-between">
                  <span>Marketplace Fees:</span>
                  <span className="text-emerald-400">$0.00 (0%)</span>
                </div>
                <div className="flex justify-between">
                  <span>Outbound Label:</span>
                  <span className="text-emerald-400">$0.00 (Local)</span>
                </div>
                <div className="flex justify-between">
                  <span>Landed COGS:</span>
                  <span className="text-blue-400">-{fmtCurrency(channelEconomics.cogs)}</span>
                </div>
                <div className="pt-1 border-t border-slate-800 flex justify-between font-bold text-slate-200">
                  <span>Net Profit:</span>
                  <span className={channelEconomics.local.net_profit >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {channelEconomics.local.net_profit >= 0 ? `+${fmtCurrency(channelEconomics.local.net_profit)}` : fmtCurrency(channelEconomics.local.net_profit)}
                    <span className="text-[10px] text-slate-400 font-normal ml-1">
                      ({formatPercent(channelEconomics.local.margin_pct, 1)})
                    </span>
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Recommendation Banner */}
          <div className="p-3 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-400 flex-shrink-0" />
              <span className="text-slate-300">{channelEconomics.reason}</span>
            </div>
            {channelEconomics.net_advantage !== 0 && (
              <span className="font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                Local Delta: {channelEconomics.net_advantage > 0 ? `+${fmtCurrency(channelEconomics.net_advantage)}` : fmtCurrency(channelEconomics.net_advantage)}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Target Listing Window & Seasonality (Listing section) */}
      {isListingSection && listingWindowSlot}
    </div>
  );
}
