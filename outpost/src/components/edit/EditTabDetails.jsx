import React, { useState, useMemo, useEffect } from 'react';
import {
  Tag, Hash, Trophy, User, Layers, Calendar,
  Shield, ShieldCheck, ExternalLink, Award, CheckCircle2, Receipt, ShoppingBag,
  Sparkles, Upload, Loader2, Image as ImageIcon, ImageOff,
  Wrench, Frame, MapPin, ChevronDown, ChevronUp, FileText, SlidersHorizontal,
  Camera, X, Star
} from 'lucide-react';
import { AUTHENTICATORS, getCertVerificationUrl, getAuthenticatorMeta } from '../../utils/certLookup';
import { fmtCurrency, formatCurrencyInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { buildEbayImageFallbackUrls } from '../../utils/imageFallback';
import { formatTargetNetInput } from '../../utils/ebayEnrichment';
import { generateSku } from '../../utils/skuGenerator';
import { pushSkuToEbay, fetchEbayTaxonomyAspects, updateItem } from '../../utils/auctionApi';
import { isNonNumberedAuthenticator } from '../../../functions/utils/authenticatorPolicy.js';
import {
  ITEM_TYPES,
  ITEM_TYPE_PROFILES,
  MEMORABILIA_CATEGORIES,
  GENERAL_CATEGORIES,
  ITEM_CONDITIONS,
  AUTH_TYPES,
  PREP_STATUSES,
  FRAMING_STATUSES,
  SOURCE_VENDORS,
  getSubtypePresetsForType,
  isFramedStatus,
  resolveItemType,
  getSmartListingWindow,
  computeAddonCost
} from '../../utils/itemCategories';
import { applyExtractionToForm } from '../../utils/itemFormMapper';
import { DynamicItemFields } from '../forms/DynamicItemFields';
import { PhotoDropExtractor } from '../listing/PhotoDropExtractor';
import { PhotoVerificationPanel } from '../photos/PhotoVerificationPanel';
import { GuidedFixBanner } from './GuidedFixBanner';
import { mergeAspectsIntoSpecs } from '../../utils/ebayEnrichment';

function normalizeHttps(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

const MEMORABILIA_PROFILE_LIST = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group === 'memorabilia');
const RETAIL_PROFILE_LIST = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group !== 'memorabilia');

function GalleryThumbTile({ url, idx, isPrimary, onPromote, onRemove }) {
  const candidates = useMemo(() => buildEbayImageFallbackUrls(url), [url]);
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setCandidateIdx(0);
    setFailed(false);
  }, [url]);

  const activeUrl = candidates[candidateIdx] || null;
  const advanceFallback = () => {
    if (candidateIdx + 1 < candidates.length) {
      setCandidateIdx(prev => prev + 1);
    } else {
      setFailed(true);
    }
  };

  return (
    <div className="relative group shrink-0">
      <button
        type="button"
        onClick={() => onPromote(url)}
        title={isPrimary ? 'Primary photo' : 'Click to set as primary photo'}
        className={`w-12 h-12 rounded-lg overflow-hidden border block cursor-pointer bg-slate-950 ${
          isPrimary ? 'border-amber-400 ring-1 ring-amber-400/60' : 'border-slate-700 hover:border-slate-500'
        }`}
      >
        {activeUrl && !failed ? (
          <img
            src={activeUrl}
            alt={`Gallery ${idx + 1}`}
            onError={advanceFallback}
            onLoad={(e) => {
              if (e.currentTarget.naturalWidth === 0) advanceFallback();
            }}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-slate-600">
            <ImageOff className="w-4 h-4" />
          </div>
        )}
      </button>
      {isPrimary && (
        <span className="absolute -top-1 -left-1 w-4 h-4 rounded-full bg-amber-400 text-slate-950 flex items-center justify-center">
          <Star className="w-2.5 h-2.5 fill-current" />
        </span>
      )}
      <button
        type="button"
        onClick={() => onRemove(url)}
        title="Remove photo"
        className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-slate-900 text-slate-300 hover:bg-rose-500 hover:text-white border border-slate-700 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
      >
        <X className="w-2.5 h-2.5" />
      </button>
    </div>
  );
}

export function EditTabDetails({
  form,
  updateField,
  onApplyFields,
  allCategories = [],
  item,
  onSwitchTab,
  activeFixGuide = null,
  onDismissFixGuide,
  onBackToReadiness,
  onOpenCopyModal,
  onCompletenessRefresh
}) {
  const [imgError, setImgError] = useState(false);
  const [imgCandidateIdx, setImgCandidateIdx] = useState(0);
  const [pushingSku, setPushingSku] = useState(false);
  const [skuFeedback, setSkuFeedback] = useState(null);
  const [loadingRequiredAspects, setLoadingRequiredAspects] = useState(false);
  const [requiredAspectsMsg, setRequiredAspectsMsg] = useState(null);
  const [localRequiredAspects, setLocalRequiredAspects] = useState(undefined);
  const [recentlyAutoFilled, setRecentlyAutoFilled] = useState(() => new Set());
  const [pinnedItemType, setPinnedItemType] = useState(false);

  // Resolve primary image URL and gallery strip
  let rawImg = item?.image_url || null;
  let imageSource = null;
  let parsedItemAttrs = {};
  if (item?.attributes) {
    try {
      parsedItemAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : (item.attributes || {});
    } catch (_) {}
  }
  let galleryImages = Array.isArray(form.image_urls) ? form.image_urls.filter(Boolean) : [];
  if (galleryImages.length === 0 && Array.isArray(parsedItemAttrs?.image_urls)) {
    galleryImages = parsedItemAttrs.image_urls.filter(Boolean);
  }
  if (!rawImg) {
    if (parsedItemAttrs?.ebay_image_url) {
      rawImg = parsedItemAttrs.ebay_image_url;
      imageSource = 'eBay Active Listing';
    } else if (parsedItemAttrs?.image_url) {
      rawImg = parsedItemAttrs.image_url;
      imageSource = 'Amazon Product';
    } else if (galleryImages[0]) {
      rawImg = galleryImages[0];
      imageSource = 'Outpost Media';
    }
  }
  if (!imageSource && rawImg) {
    imageSource = rawImg.includes('ebayimg') ? 'eBay Active Listing' : (rawImg.includes('amazon') ? 'Amazon Product' : 'Outpost Media');
  }
  const imageUrl = normalizeHttps(form.image_url || rawImg);
  const primaryImageCandidates = useMemo(() => buildEbayImageFallbackUrls(imageUrl), [imageUrl]);
  const activePrimaryImageUrl = primaryImageCandidates[imgCandidateIdx] || null;
  const advancePrimaryImageFallback = () => {
    if (imgCandidateIdx + 1 < primaryImageCandidates.length) {
      setImgCandidateIdx(prev => prev + 1);
    } else {
      setImgError(true);
    }
  };

  // Active item_type profile (Single Taxonomy Source of Truth)
  const autoResolvedType = useMemo(
    () => resolveItemType(form.category, form.item_name, Boolean(form.is_vinescout)),
    [form.category, form.item_name, form.is_vinescout]
  );
  const activeItemType = (form.item_type && ITEM_TYPE_PROFILES[form.item_type])
    ? form.item_type
    : autoResolvedType;
  const activeProfile = ITEM_TYPE_PROFILES[activeItemType] || ITEM_TYPE_PROFILES[ITEM_TYPES.GENERAL_RESALE];
  const isCustomProfile = Boolean(form.item_type && form.item_type !== autoResolvedType);

  const hasAuthOrMemData = Boolean(
    form.athlete_person || form.authenticator || form.cert_number || form.auth_type || form.inscription
  );
  const [forceShowMemorabilia, setForceShowMemorabilia] = useState(false);
  const [showExtractor, setShowExtractor] = useState(() => !imageUrl);
  const [showGuardrails, setShowGuardrails] = useState(false);
  const [showListingSpecs, setShowListingSpecs] = useState(() => Boolean(
    form.specs || form.features || form.compatibility || form.condition_header || form.condition_subheader
  ));
  const [showMobileProration, setShowMobileProration] = useState(false);

  // Reset per-item ephemeral toggles when switching items
  useEffect(() => {
    setImgError(false);
    setImgCandidateIdx(0);
    setRecentlyAutoFilled(new Set());
    setPinnedItemType(false);
    setForceShowMemorabilia(false);
    setLocalRequiredAspects(undefined);
    setRequiredAspectsMsg(null);
    setShowExtractor(!imageUrl);
    setShowListingSpecs(Boolean(
      form.specs || form.features || form.compatibility || form.condition_header || form.condition_subheader
    ));
  }, [item?.id]);

  useEffect(() => {
    if (!activeFixGuide) return;
    if (activeFixGuide.anchorId === 'fix-anchor-auth-cert') {
      setForceShowMemorabilia(true);
    }
    if (activeFixGuide.code === 'missing_photos') {
      setShowExtractor(true);
    }
  }, [activeFixGuide?.anchorId, activeFixGuide?.code]);

  const showMemorabiliaSections = activeProfile.isMemorabilia || forceShowMemorabilia || hasAuthOrMemData;
  const showAuthSection = showMemorabiliaSections;
  const showFrameDims = isFramedStatus(form.framing_status);
  const isAutomotive = activeItemType === ITEM_TYPES.RETAIL_AUTOMOTIVE;
  const isVineLinked = Boolean(form.is_vinescout || form.asin || form.order_id);
  const isNonNumberedAuth = isNonNumberedAuthenticator(form.authenticator);

  const ebayCategoryId = String(parsedItemAttrs?.category_id || item?.category_id || '').trim();
  const ebayCategoryPath = String(parsedItemAttrs?.category_path || item?.category_path || '').trim();
  const ebayAspectsObj = parsedItemAttrs?.ebay_aspects && typeof parsedItemAttrs.ebay_aspects === 'object' ? parsedItemAttrs.ebay_aspects : {};
  const filledAspectsCount = Object.values(ebayAspectsObj).filter(v => Array.isArray(v) ? v.some(x => String(x ?? '').trim() !== '') : String(v ?? '').trim() !== '').length;
  const rawRequiredAspects = localRequiredAspects !== undefined
    ? localRequiredAspects
    : parsedItemAttrs?.ebay_aspects_required;
  const hasLoadedRequiredList = Array.isArray(rawRequiredAspects);
  const loadedRequiredAspects = hasLoadedRequiredList
    ? rawRequiredAspects.map(r => String(r ?? '').trim()).filter(Boolean)
    : [];
  const hasEbayDescription = String(parsedItemAttrs?.ebay_description || item?.ebay_description || '').replace(/<[^>]*>/g, ' ').trim().length > 0;

  const isAnchorActive = (id) => activeFixGuide?.anchorId === id;
  const anchorHighlightCls = (id) => (
    isAnchorActive(id)
      ? 'ring-2 ring-amber-400/90 border-amber-400/80 shadow-lg shadow-amber-500/15 transition-all'
      : ''
  );

  const handleLoadRequiredSpecifics = async () => {
    if (!item?.id || !ebayCategoryId) return;
    setLoadingRequiredAspects(true);
    setRequiredAspectsMsg(null);
    try {
      const res = await fetchEbayTaxonomyAspects(ebayCategoryId);
      const rawReq = Array.isArray(res?.required)
        ? res.required
        : (Array.isArray(res?.required_aspects)
          ? res.required_aspects
          : (Array.isArray(res?.aspects)
            ? res.aspects
              .filter(a => a?.required || a?.aspectConstraint?.aspectRequired)
              .map(a => a?.name || a?.localizedAspectName)
            : []));
      const reqNames = Array.from(new Set(rawReq.map(n => String(n || '').trim()).filter(Boolean)));
      await updateItem(item.id, { attributes: { ebay_aspects_required: reqNames } });
      setLocalRequiredAspects(reqNames);
      setRequiredAspectsMsg({
        type: 'success',
        text: reqNames.length > 0
          ? `Loaded ${reqNames.length} required specific(s) for category #${ebayCategoryId}.`
          : `Category #${ebayCategoryId} verified: 0 required specifics.`
      });
      if (activeFixGuide?.code === 'required_aspects_unknown') {
        onDismissFixGuide?.();
      }
      await onCompletenessRefresh?.();
    } catch (err) {
      setRequiredAspectsMsg({
        type: 'error',
        text: err?.message || 'Failed to load required specifics from eBay Taxonomy API.'
      });
    } finally {
      setLoadingRequiredAspects(false);
    }
  };

  const certMeta = getAuthenticatorMeta(form.authenticator);
  const autoCertUrl = getCertVerificationUrl(form.authenticator, form.cert_number);
  const effectiveCertUrl = form.cert_verification_url || autoCertUrl;

  const proratedTax = Number(item?.prorated_tax || 0);
  const proratedShip = Number(item?.prorated_shipping || 0);
  const proratedDisc = Number(item?.prorated_discount || 0);
  const proratedNet = proratedTax + proratedShip - proratedDisc;

  const subtypePresets = getSubtypePresetsForType(activeItemType);
  const extraCategories = allCategories.filter(
    c => !MEMORABILIA_CATEGORIES.includes(c) && !GENERAL_CATEGORIES.includes(c)
  );

  const handleFieldEdit = (key, val) => {
    updateField(key, val);
    if (recentlyAutoFilled.has(key)) {
      setRecentlyAutoFilled(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const ringClass = (key) => (
    recentlyAutoFilled.has(key)
      ? 'ring-2 ring-amber-400/70 border-amber-400/70 bg-amber-500/5 transition-all'
      : ''
  );

  const handleCategoryChange = (newCat) => {
    handleFieldEdit('category', newCat);
    const resolved = resolveItemType(newCat, form.item_name, Boolean(form.is_vinescout));
    if (!pinnedItemType) {
      handleFieldEdit('item_type', resolved);
    }
    if (resolved === ITEM_TYPES.AUTOGRAPHED_APPAREL || resolved === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR) {
      updateField('is_wearable', true);
    } else {
      updateField('is_wearable', false);
    }
    if (String(newCat).toLowerCase() === 'pickguard') {
      updateField('signed_surface', 'Pickguard');
      updateField('guitar_type', 'Pickguard Only');
    }
    if (String(newCat).toLowerCase() === 'custom jersey') {
      updateField('jersey_style', 'Custom Stitched');
      updateField('is_custom_jersey', true);
      updateField('is_wearable', true);
    }
    if (!String(form.best_listing_window || '').trim() && newCat) {
      updateField('best_listing_window', getSmartListingWindow(resolved, newCat, form.sport_genre, form.item_name));
    }
  };

  const handleItemTypeChange = (nextType) => {
    setPinnedItemType(Boolean(nextType));
    handleFieldEdit('item_type', nextType);
    const prof = ITEM_TYPE_PROFILES[nextType];
    if (prof) {
      const wearable = nextType === ITEM_TYPES.AUTOGRAPHED_APPAREL || nextType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR;
      updateField('is_wearable', wearable);
    }
    if (!String(form.best_listing_window || '').trim() && nextType) {
      updateField('best_listing_window', getSmartListingWindow(nextType, form.category, form.sport_genre, form.item_name));
    }
  };

  const handleDynamicProfileFieldChange = (key, val) => {
    handleFieldEdit(key, val);
    if (key === 'jersey_style') {
      updateField('is_wearable', true);
      updateField('is_custom_jersey', val === 'Custom Stitched');
      if (val === 'Custom Stitched' && !form.item_subtype) {
        updateField('item_subtype', 'Custom Stitched');
      }
    } else if (key === 'signed_surface') {
      const isPickguard = String(val || '').toLowerCase().includes('pickguard');
      if (activeItemType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT) {
        updateField('is_pickguard_guitar', isPickguard && String(form.guitar_type || '').toLowerCase() !== 'pickguard only');
      }
    } else if (key === 'guitar_type') {
      const lower = String(val || '').toLowerCase();
      const isPickguardSurface = String(form.signed_surface || '').toLowerCase().includes('pickguard');
      if (lower.includes('display acoustic')) {
        updateField('is_pickguard_guitar', isPickguardSurface || !form.signed_surface);
        if (!form.signed_surface) updateField('signed_surface', 'Pickguard');
      } else if (lower === 'pickguard only') {
        updateField('is_pickguard_guitar', false);
        updateField('signed_surface', 'Pickguard');
      }
    }
  };

  const handleApplyPhotoExtraction = (extracted, overwrite = false) => {
    const { patch, appliedKeys } = applyExtractionToForm(form, extracted, {
      overwrite,
      mergeAspectsIntoSpecs
    });
    if (appliedKeys.length === 0) return;

    if (patch.image_url) setImgError(false);
    if (patch.authenticator || patch.cert_number || extracted?.is_signed_detected) {
      setForceShowMemorabilia(true);
    }
    if (patch.specs || patch.features || patch.compatibility || patch.condition_header || patch.condition_subheader) {
      setShowListingSpecs(true);
    }

    if (onApplyFields) {
      onApplyFields(patch);
    } else {
      for (const [k, v] of Object.entries(patch)) {
        updateField(k, v);
      }
    }
    setRecentlyAutoFilled(new Set(appliedKeys));
  };

  const handlePromotePrimaryImage = (url) => {
    updateField('image_url', url);
    setImgError(false);
  };

  const handleRemoveGalleryImage = (url) => {
    const next = galleryImages.filter(u => u !== url);
    updateField('image_urls', next);
    if (form.image_url === url) {
      updateField('image_url', next[0] || '');
    }
  };

  const handlePushSku = async () => {
    if (!item?.id || !form.sku?.trim()) return;
    setPushingSku(true);
    setSkuFeedback(null);
    try {
      const res = await pushSkuToEbay(item.id, form.sku.trim());
      setSkuFeedback({ type: 'success', text: res?.message || 'SKU pushed to eBay' });
    } catch (err) {
      setSkuFeedback({ type: 'error', text: err?.message || 'SKU push failed' });
    } finally {
      setPushingSku(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* CARD 1: Product Media, Gallery & Smart Photo / Pristine Intake */}
      <div
        data-fix-anchor="fix-anchor-photos"
        className={`rounded-xl bg-slate-900/70 border border-slate-800 overflow-hidden space-y-0 ${anchorHighlightCls('fix-anchor-photos')}`}
      >
        {isAnchorActive('fix-anchor-photos') && (
          <div className="p-3 pb-0">
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-photos"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
            />
          </div>
        )}
        <div className="flex flex-col sm:flex-row gap-4 p-3.5">
          <div className="w-full sm:w-28 h-28 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center overflow-hidden flex-shrink-0 relative">
            {activePrimaryImageUrl && !imgError ? (
              <img
                src={activePrimaryImageUrl}
                alt="Item Media"
                className="w-full h-full object-contain p-1 rounded-lg"
                onError={advancePrimaryImageFallback}
                onLoad={(e) => {
                  if (e.currentTarget.naturalWidth === 0) advancePrimaryImageFallback();
                }}
              />
            ) : (
              <div className="flex flex-col items-center justify-center text-slate-600 gap-1 text-center p-2">
                <ImageOff className="w-6 h-6" />
                <span className="text-[10px]">No photo</span>
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 flex flex-col justify-between py-0.5">
            <div>
              <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5 text-amber-400" />
                  <span>Product Media &amp; Smart Auto-Fill</span>
                </span>
                {imageSource && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">
                    {imageSource}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400">
                Drop photos or paste a Pristine Auction URL to auto-fill category specifics, COA lookup, and eBay listing fields.
              </p>
            </div>

            <div className="mt-2 flex items-center gap-2 flex-wrap">
              {imageUrl && !imgError && (
                <a
                  href={imageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg border border-slate-700 transition-colors"
                >
                  <ExternalLink className="w-3 h-3 text-amber-400" />
                  <span>Open Full-Res</span>
                </a>
              )}
              <button
                type="button"
                onClick={() => setShowExtractor(v => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
                  showExtractor
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                    : 'bg-slate-800/80 hover:bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                <Camera className="w-3.5 h-3.5 text-amber-400" />
                <span>AI Photo / Pristine Import</span>
                {showExtractor ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
              {onSwitchTab && (
                <button
                  type="button"
                  onClick={() => onSwitchTab('vinescout')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
                    isVineLinked
                      ? 'bg-teal-500/15 hover:bg-teal-500/25 text-teal-300 border-teal-500/35'
                      : 'bg-slate-800/70 hover:bg-slate-800 text-slate-400 hover:text-teal-300 border-slate-700/80'
                  }`}
                >
                  <ShoppingBag className="w-3 h-3" />
                  <span>{isVineLinked ? `VineScout${form.asin ? ` (${form.asin})` : ''}` : 'Link VineScout'}</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Asset Gallery Strip */}
        {galleryImages.length > 0 && (
          <div className="px-3.5 pb-3 flex items-center gap-2 overflow-x-auto border-t border-slate-800/60 pt-2.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 shrink-0">
              Gallery ({galleryImages.length})
            </span>
            {galleryImages.map((u, idx) => (
              <GalleryThumbTile
                key={`${u}-${idx}`}
                url={u}
                idx={idx}
                isPrimary={normalizeHttps(u) === imageUrl}
                onPromote={handlePromotePrimaryImage}
                onRemove={handleRemoveGalleryImage}
              />
            ))}
          </div>
        )}

        {/* Collapsible PhotoDropExtractor */}
        {showExtractor && (
          <div className="px-3.5 pb-3.5 pt-1 border-t border-slate-800/70">
            <PhotoDropExtractor
              itemId={item?.id}
              title={form.item_name}
              productType={form.category}
              itemCategory={form.category}
              currentForm={form}
              attachedImageUrls={imageUrl ? [imageUrl, ...galleryImages] : galleryImages}
              onApplyExtracted={handleApplyPhotoExtraction}
            />
          </div>
        )}
      </div>

      {/* Recommendation #5: Photo Health, eBay Parity & Memorabilia Hologram Review */}
      <div
        data-fix-anchor="fix-anchor-photo-verification"
        className={`rounded-xl space-y-2 ${anchorHighlightCls('fix-anchor-photo-verification')}`}
      >
        <GuidedFixBanner
          guide={activeFixGuide}
          anchorId="fix-anchor-photo-verification"
          onDismiss={onDismissFixGuide}
          onBackToReadiness={onBackToReadiness}
        />
        <PhotoVerificationPanel item={item} form={form} />
      </div>

      {/* Auto-fill banner when fields were recently populated */}
      {recentlyAutoFilled.size > 0 && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
          <span className="flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>Highlighted {recentlyAutoFilled.size} newly auto-filled field(s). Review and click Save Item to persist.</span>
          </span>
          <button
            type="button"
            onClick={() => setRecentlyAutoFilled(new Set())}
            className="text-[10px] font-bold uppercase text-amber-300 hover:text-amber-100 cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* CARD 2: Classification, Identity & Storage */}
      <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3.5">
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Tag className="w-4 h-4 text-amber-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Classification, Identity &amp; Storage
            </span>
          </div>
          {!activeProfile.isMemorabilia && (
            <button
              type="button"
              onClick={() => setForceShowMemorabilia(v => !v)}
              className={`min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                forceShowMemorabilia
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                  : 'bg-slate-800/80 text-slate-400 hover:text-slate-200 border-slate-700'
              }`}
            >
              {forceShowMemorabilia ? 'Signed / Memorabilia: ON' : 'Signed / Memorabilia Item?'}
            </button>
          )}
        </div>

        {/* Internal Item Name + Separate eBay Title */}
        <div className="space-y-2.5">
          <div>
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-300 mb-1">
              <span>Internal Item Name <span className="text-rose-400">*</span></span>
              <span className="text-[10px] font-normal text-slate-400">Internal name only - not pushed to eBay</span>
            </label>
            <input
              type="text"
              value={form.item_name || ''}
              onChange={e => handleFieldEdit('item_name', e.target.value)}
              className={`input-field text-sm font-semibold text-white ${ringClass('item_name')}`}
              placeholder="e.g. Ken Griffey Jr. Signed Mariners Jersey (JSA)"
              required
            />
          </div>
          <div
            data-fix-anchor="fix-anchor-ebay-title"
            className={`rounded-lg space-y-2 ${isAnchorActive('fix-anchor-ebay-title') ? 'p-2.5 bg-slate-950/60 border border-amber-400/70 ' + anchorHighlightCls('fix-anchor-ebay-title') : ''}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-ebay-title"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
            />
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-200 mb-1">
              <span>eBay Title</span>
              <span className={`text-[10px] font-mono font-bold ${
                (form.ebay_title || '').length > 80 ? 'text-amber-300' : 'text-slate-300'
              }`}>
                {(form.ebay_title || '').length}/80 chars
              </span>
            </label>
            <input
              type="text"
              data-fix-focus="true"
              value={form.ebay_title || ''}
              onChange={e => handleFieldEdit('ebay_title', e.target.value)}
              className={`input-field text-xs font-medium text-cyan-100 ${
                (form.ebay_title || '').length > 80 ? 'border-amber-500/60' : ''
              } ${ringClass('ebay_title')}`}
              placeholder="Seeded from live eBay title at baseline (max 80 chars for eBay)"
            />
            {(form.ebay_title || '').length > 80 && (
              <p className="text-[10px] text-amber-300 mt-1">
                Over eBay's 80-character limit. Shorten to 80 characters or fewer before pushing to eBay.
              </p>
            )}
          </div>
        </div>

        {/* Profile (item_type) + Category */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300 mb-1">
              <span className="flex items-center gap-1.5">
                <Layers className="w-3 h-3 text-amber-400" />
                <span>Item Profile (Schema)</span>
              </span>
              <span className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded ${
                isCustomProfile
                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                  : 'bg-slate-800 text-slate-400'
              }`}>
                {isCustomProfile ? 'Custom Profile' : 'Auto-matched'}
              </span>
            </label>
            <select
              value={activeItemType}
              onChange={e => handleItemTypeChange(e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('item_type')}`}
            >
              <optgroup label="Memorabilia & Collectibles">
                {MEMORABILIA_PROFILE_LIST.map(p => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </optgroup>
              <optgroup label="Retail, Consumer & Amazon / Vine">
                {RETAIL_PROFILE_LIST.map(p => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </optgroup>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Category</label>
            <select
              value={form.category || ''}
              onChange={e => handleCategoryChange(e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('category')}`}
            >
              <option value="">Select Category...</option>
              <optgroup label="Memorabilia & Collectibles">
                {MEMORABILIA_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </optgroup>
              <optgroup label="General & Retail">
                {GENERAL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </optgroup>
              {extraCategories.length > 0 && (
                <optgroup label="Custom / Existing">
                  {extraCategories.map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
              )}
            </select>
          </div>
        </div>

        {/* Subtype, SKU, Storage Location, Quantity */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Subtype / Variant</label>
            <input
              type="text"
              list="edit-item-subtype-presets"
              value={form.item_subtype || ''}
              onChange={e => handleFieldEdit('item_subtype', e.target.value)}
              className={`input-field text-xs ${ringClass('item_subtype')}`}
              placeholder="e.g. Custom Stitched, Riddell Mini"
            />
            <datalist id="edit-item-subtype-presets">
              {subtypePresets.map(p => <option key={p} value={p} />)}
            </datalist>
          </div>

          <div>
            <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300 mb-1">
              <span className="flex items-center gap-1"><Hash className="w-3 h-3 text-slate-400" />SKU</span>
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => updateField('sku', generateSku(form.category || 'ITEM'))}
                  className="text-[10px] font-bold text-amber-400 hover:text-amber-300 cursor-pointer"
                >
                  Auto
                </button>
                {item?.ebay_listing_id && form.sku?.trim() && (
                  <button
                    type="button"
                    disabled={pushingSku}
                    onClick={handlePushSku}
                    className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300 cursor-pointer disabled:opacity-50 inline-flex items-center gap-0.5"
                  >
                    {pushingSku ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Upload className="w-2.5 h-2.5" />}
                    <span>Push</span>
                  </button>
                )}
              </span>
            </label>
            <input
              type="text"
              value={form.sku || ''}
              onChange={e => updateField('sku', e.target.value)}
              className="input-field text-xs font-mono"
              placeholder="OUT-XXXX"
            />
            {skuFeedback && (
              <div className={`text-[10px] mt-1 ${skuFeedback.type === 'success' ? 'text-emerald-400' : 'text-rose-400'}`}>
                {skuFeedback.text}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 lg:col-span-2">
            <div
              data-fix-anchor="fix-anchor-storage-location"
              className={`rounded-lg space-y-1.5 ${isAnchorActive('fix-anchor-storage-location') ? 'p-2 bg-slate-950/60 border border-amber-400/70 ' + anchorHighlightCls('fix-anchor-storage-location') : ''}`}
            >
              <GuidedFixBanner
                guide={activeFixGuide}
                anchorId="fix-anchor-storage-location"
                onDismiss={onDismissFixGuide}
                onBackToReadiness={onBackToReadiness}
              />
              <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
                <MapPin className="w-3 h-3 text-slate-400" />Bin / Storage
              </label>
              <input
                type="text"
                data-fix-focus="true"
                value={form.storage_location || ''}
                onChange={e => updateField('storage_location', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="Bin A-4"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Qty</label>
              <input
                type="number"
                min="1"
                value={form.quantity ?? 1}
                onChange={e => updateField('quantity', e.target.value)}
                className="input-field text-xs font-mono"
              />
            </div>
          </div>
        </div>
      </div>

      {/* CARD 3: Category-Specific Attributes (Dynamic Profile Card) */}
      <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3.5">
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              {activeProfile.label}
            </span>
          </div>
          <span className="text-[10px] text-slate-400">
            Drives eBay Specifics, Comps &amp; Multi-Channel Copy
          </span>
        </div>

        {/* Memorabilia Subject Row */}
        {showMemorabiliaSections && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pb-2 border-b border-slate-800/70">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
                <User className="w-3 h-3 text-amber-400" />Signer / Subject
              </label>
              <input
                type="text"
                value={form.athlete_person || ''}
                onChange={e => handleFieldEdit('athlete_person', e.target.value)}
                className={`input-field text-xs ${ringClass('athlete_person')}`}
                placeholder="e.g. Ken Griffey Jr."
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Team / Band / Franchise</label>
              <input
                type="text"
                value={form.team_or_band || ''}
                onChange={e => handleFieldEdit('team_or_band', e.target.value)}
                className={`input-field text-xs ${ringClass('team_or_band')}`}
                placeholder="e.g. Seattle Mariners"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
                <Trophy className="w-3 h-3 text-slate-400" />Sport / Genre
              </label>
              <input
                type="text"
                value={form.sport_genre || ''}
                onChange={e => handleFieldEdit('sport_genre', e.target.value)}
                className={`input-field text-xs ${ringClass('sport_genre')}`}
                placeholder="Baseball, NFL, Rock, Movie"
              />
            </div>
            {(activeItemType !== ITEM_TYPES.TRADING_CARD_SLAB || form.inscription) && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Inscription</label>
                <input
                  type="text"
                  value={form.inscription || ''}
                  onChange={e => handleFieldEdit('inscription', e.target.value)}
                  className={`input-field text-xs ${ringClass('inscription')}`}
                  placeholder='e.g. HOF 2016, SB MVP'
                />
              </div>
            )}
          </div>
        )}

        {/* Dynamic Profile Fields from FIELD_DEFS */}
        <DynamicItemFields
          mode="profile"
          itemType={activeItemType}
          values={form}
          highlightedKeys={recentlyAutoFilled}
          excludeKeys={isAutomotive ? [] : ['compatibility']}
          onChange={handleDynamicProfileFieldChange}
        />

        {/* Collapsible Multi-Platform Rule Guardrails & Target Net */}
        <div className="pt-2 border-t border-slate-800/70">
          <button
            type="button"
            onClick={() => setShowGuardrails(v => !v)}
            className="w-full flex items-center justify-between min-h-[36px] sm:min-h-0 py-1 text-xs font-semibold text-slate-400 hover:text-slate-200 cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-slate-400" />
              <span>Multi-Platform Rule Guardrails, Included Items &amp; Target Net</span>
            </span>
            {showGuardrails ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {showGuardrails && (
            <div className="mt-2.5 pt-2.5 border-t border-slate-800/60 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Included in Sale</label>
                  <input
                    type="text"
                    value={form.included_in_sale || ''}
                    onChange={e => handleFieldEdit('included_in_sale', e.target.value)}
                    className={`input-field text-xs ${ringClass('included_in_sale')}`}
                    placeholder="e.g. Signed Jersey + JSA COA Card"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Target Net Payout ($)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={formatTargetNetInput(form.target_net)}
                    onChange={e => updateField('target_net', e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'))}
                    className="input-field text-xs font-mono"
                    placeholder="Optional net goal"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(form.is_wearable)}
                    onChange={e => updateField('is_wearable', e.target.checked)}
                    className="rounded border-slate-700 bg-slate-900 text-amber-500"
                  />
                  <span>Wearable Apparel</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(form.is_custom_jersey)}
                    onChange={e => updateField('is_custom_jersey', e.target.checked)}
                    className="rounded border-slate-700 bg-slate-900 text-amber-500"
                  />
                  <span>Custom Stitched Jersey (No Pro-Brand Claim)</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(form.is_pickguard_guitar)}
                    onChange={e => updateField('is_pickguard_guitar', e.target.checked)}
                    className="rounded border-slate-700 bg-slate-900 text-amber-500"
                  />
                  <span>Signed Pickguard Guitar</span>
                </label>
              </div>

              {(parsedItemAttrs?.category_id || parsedItemAttrs?.category_path) && (
                <div className="text-[11px] text-slate-400 bg-slate-950/60 px-2.5 py-1.5 rounded-lg border border-slate-800/80 font-mono">
                  eBay Category: {parsedItemAttrs.category_path || ''} {parsedItemAttrs.category_id ? `(#${parsedItemAttrs.category_id})` : ''}
                </div>
              )}
            </div>
          )}

          {/* Compact eBay Category & Required Item Specifics Block */}
          <div
            data-fix-anchor="fix-anchor-ebay-specifics"
            className={`rounded-xl bg-slate-950/60 border border-slate-800/90 p-3 space-y-2 ${anchorHighlightCls('fix-anchor-ebay-specifics')}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-ebay-specifics"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
              actionButton={
                activeFixGuide?.actionType === 'load_required_specifics' && ebayCategoryId ? (
                  <button
                    type="button"
                    onClick={handleLoadRequiredSpecifics}
                    disabled={loadingRequiredAspects}
                    className="px-2.5 py-1 rounded-lg text-[10.5px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {loadingRequiredAspects && <Loader2 className="w-3 h-3 animate-spin" />}
                    <span>Load Required Specifics</span>
                  </button>
                ) : onOpenCopyModal ? (
                  <button
                    type="button"
                    onClick={onOpenCopyModal}
                    className="px-2.5 py-1 rounded-lg text-[10.5px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>Open Listing Builder</span>
                  </button>
                ) : null
              }
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300">
                <span className="font-semibold text-slate-200">
                  eBay Specifics:
                </span>
                <span className="font-mono text-slate-300">
                  {ebayCategoryId ? `Cat #${ebayCategoryId}${ebayCategoryPath ? ` (${ebayCategoryPath})` : ''}` : 'No category ID'}
                </span>
                <span>{filledAspectsCount} filled</span>
                <span className={hasLoadedRequiredList ? 'text-emerald-300' : 'text-amber-300'}>
                  {hasLoadedRequiredList
                    ? (loadedRequiredAspects.length > 0
                      ? `${loadedRequiredAspects.length} required loaded`
                      : '0 required (verified)')
                    : (ebayCategoryId ? 'Required list not loaded' : 'Assign category first')}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {ebayCategoryId && item?.id && (
                  <button
                    type="button"
                    onClick={handleLoadRequiredSpecifics}
                    disabled={loadingRequiredAspects}
                    className="px-2.5 py-1 rounded-lg text-[10.5px] font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/35 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {loadingRequiredAspects && <Loader2 className="w-3 h-3 animate-spin" />}
                    <span>{hasLoadedRequiredList ? 'Reload Required Specifics' : 'Load Required Specifics'}</span>
                  </button>
                )}
                {onOpenCopyModal && (
                  <button
                    type="button"
                    onClick={onOpenCopyModal}
                    className="px-2.5 py-1 rounded-lg text-[10.5px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
                  >
                    Open Listing Builder
                  </button>
                )}
              </div>
            </div>
            {requiredAspectsMsg && (
              <div className={`text-[11px] px-2.5 py-1.5 rounded-lg border ${
                requiredAspectsMsg.type === 'success'
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                  : 'bg-red-500/10 border-red-500/30 text-red-200'
              }`}>
                {requiredAspectsMsg.text}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* CARD 4: Authentication & Certification */}
      {showAuthSection && (
        <div
          data-fix-anchor="fix-anchor-auth-cert"
          className={`p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3 ${anchorHighlightCls('fix-anchor-auth-cert')}`}
        >
          <GuidedFixBanner
            guide={activeFixGuide}
            anchorId="fix-anchor-auth-cert"
            onDismiss={onDismissFixGuide}
            onBackToReadiness={onBackToReadiness}
          />
          <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2">
              {form.cert_verified ? (
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
              ) : (
                <Shield className="w-4 h-4 text-amber-400" />
              )}
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Authentication &amp; Certification
              </span>
              {certMeta && (
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${certMeta.badgeColor}`}>
                  {certMeta.id}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => updateField('cert_verified', !form.cert_verified)}
                className={`min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-bold border inline-flex items-center gap-1 cursor-pointer ${
                  form.cert_verified
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200 border-slate-700'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  {isNonNumberedAuth
                    ? (form.cert_verified ? 'COA Confirmed' : 'Confirm COA')
                    : (form.cert_verified ? 'Verified' : 'Mark Verified')}
                </span>
              </button>

              {effectiveCertUrl && (
                <a
                  href={effectiveCertUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35 inline-flex items-center gap-1"
                >
                  <ExternalLink className="w-3 h-3" />
                  <span>Open Lookup</span>
                </a>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
                <Award className="w-3 h-3 text-amber-400" />Authenticator
              </label>
              <input
                type="text"
                list="edit-auth-presets"
                value={form.authenticator || ''}
                onChange={e => handleFieldEdit('authenticator', e.target.value)}
                className={`input-field text-xs ${ringClass('authenticator')}`}
                placeholder="JSA, Beckett, PSA..."
              />
              <datalist id="edit-auth-presets">
                {AUTHENTICATORS.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </datalist>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Auth Type / Tier</label>
              <select
                value={form.auth_type || ''}
                onChange={e => handleFieldEdit('auth_type', e.target.value)}
                className={`input-field text-xs text-slate-200 ${ringClass('auth_type')}`}
              >
                <option value="">Select Tier...</option>
                {AUTH_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Cert / Hologram #</label>
              <input
                type="text"
                data-fix-focus="true"
                value={form.cert_number || ''}
                onChange={e => handleFieldEdit('cert_number', e.target.value)}
                className={`input-field text-xs font-mono ${ringClass('cert_number')}`}
                placeholder={isNonNumberedAuth ? 'Optional (paper COA)' : 'e.g. WA123456'}
              />
              {isNonNumberedAuth && (
                <p className="text-[10px] text-cyan-300/90 mt-1">
                  Optional (non-numbered paper COA). Confirm via COA Confirmed or Photo Visual Review.
                </p>
              )}
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Verification URL</label>
              <input
                type="url"
                value={form.cert_verification_url || ''}
                onChange={e => handleFieldEdit('cert_verification_url', e.target.value)}
                className={`input-field text-xs font-mono ${ringClass('cert_verification_url')}`}
                placeholder={autoCertUrl || 'https://...'}
              />
            </div>
          </div>
        </div>
      )}

      {/* CARD 5: Condition, Prep, Framing & Listing Copy Specs */}
      <div
        data-fix-anchor="fix-anchor-listing-specs"
        className={`p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3.5 ${anchorHighlightCls('fix-anchor-listing-specs')}`}
      >
        <GuidedFixBanner
          guide={activeFixGuide}
          anchorId="fix-anchor-listing-specs"
          onDismiss={onDismissFixGuide}
          onBackToReadiness={onBackToReadiness}
          actionButton={onOpenCopyModal ? (
            <button
              type="button"
              onClick={onOpenCopyModal}
              className="px-2.5 py-1 rounded-lg text-[10.5px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
            >
              Open Listing Builder
            </button>
          ) : null}
        />
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Wrench className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Condition, Prep, Framing &amp; Listing Specs
            </span>
          </div>
          {showMemorabiliaSections && (
            <button
              type="button"
              onClick={() => handleFieldEdit('item_condition', 'Authentic Used / Game-Used')}
              className="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 cursor-pointer"
            >
              Set Authentic Used
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/60 border border-slate-800/80 text-[11px]">
          <span className="text-slate-300">
            Buyer-facing eBay description:{' '}
            <strong className={hasEbayDescription ? 'text-emerald-300' : 'text-amber-300'}>
              {hasEbayDescription ? 'Populated' : 'Empty'}
            </strong>
          </span>
          {onOpenCopyModal && (
            <button
              type="button"
              onClick={onOpenCopyModal}
              className="text-[10.5px] font-bold text-amber-300 hover:text-amber-200 cursor-pointer"
            >
              Edit in Listing Builder
            </button>
          )}
        </div>

        <div className={`grid grid-cols-1 sm:grid-cols-2 ${showFrameDims ? 'lg:grid-cols-4' : 'lg:grid-cols-3'} gap-3`}>
          <div
            data-fix-anchor="fix-anchor-condition"
            className={`rounded-lg space-y-1.5 ${isAnchorActive('fix-anchor-condition') ? 'p-2 bg-slate-950/60 border border-amber-400/70 ' + anchorHighlightCls('fix-anchor-condition') : ''}`}
          >
            <GuidedFixBanner
              guide={activeFixGuide}
              anchorId="fix-anchor-condition"
              onDismiss={onDismissFixGuide}
              onBackToReadiness={onBackToReadiness}
              actionButton={activeFixGuide?.actionType === 'open_listing_builder' && onOpenCopyModal ? (
                <button
                  type="button"
                  onClick={onOpenCopyModal}
                  className="px-2 py-1 rounded-lg text-[10px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
                >
                  Open Listing Builder
                </button>
              ) : null}
            />
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Item Condition</label>
            <select
              data-fix-focus="true"
              value={form.item_condition || ''}
              onChange={e => handleFieldEdit('item_condition', e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('item_condition')}`}
            >
              <option value="">Select Condition...</option>
              {ITEM_CONDITIONS.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Prep Status</label>
            <select
              value={form.prep_status || 'Ready'}
              onChange={e => updateField('prep_status', e.target.value)}
              className="input-field text-xs text-slate-200"
            >
              {PREP_STATUSES.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
              <Frame className="w-3 h-3 text-slate-400" />Framing / Display
            </label>
            <select
              value={form.framing_status || ''}
              onChange={e => handleFieldEdit('framing_status', e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('framing_status')}`}
            >
              <option value="">None / Standard</option>
              {FRAMING_STATUSES.map(fs => <option key={fs} value={fs}>{fs}</option>)}
            </select>
          </div>

          {showFrameDims && (
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Outer Frame Dimensions</label>
              <input
                type="text"
                value={form.frame_dimensions || ''}
                onChange={e => handleFieldEdit('frame_dimensions', e.target.value)}
                className={`input-field text-xs ${ringClass('frame_dimensions')}`}
                placeholder="e.g. 22x26 in"
              />
            </div>
          )}
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1">
            Buyer-Facing Condition Notes
          </label>
          <textarea
            rows={2}
            value={form.condition_notes || ''}
            onChange={e => handleFieldEdit('condition_notes', e.target.value)}
            className={`input-field text-xs resize-none ${ringClass('condition_notes')}`}
            placeholder="Visible condition details shown on marketplace listings..."
          />
        </div>

        {/* Collapsible Listing Specs, Features & Fitment Drawer */}
        <div className="pt-2 border-t border-slate-800/70">
          <button
            type="button"
            onClick={() => setShowListingSpecs(v => !v)}
            className="w-full flex items-center justify-between min-h-[36px] sm:min-h-0 py-1 text-xs font-semibold text-slate-300 hover:text-white cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-amber-400" />
              <span>Listing Copy Specs, Bullet Features &amp; Fitment</span>
              {(form.specs || form.features || form.compatibility) && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  Populated
                </span>
              )}
            </span>
            {showListingSpecs ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {showListingSpecs && (
            <div className="mt-2.5 pt-2.5 border-t border-slate-800/60 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Condition Header Banner</label>
                  <input
                    type="text"
                    value={form.condition_header || ''}
                    onChange={e => handleFieldEdit('condition_header', e.target.value)}
                    className={`input-field text-xs ${ringClass('condition_header')}`}
                    placeholder="e.g. AUTHENTIC HAND-SIGNED COLLECTIBLE"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Condition Subheader</label>
                  <input
                    type="text"
                    value={form.condition_subheader || ''}
                    onChange={e => handleFieldEdit('condition_subheader', e.target.value)}
                    className={`input-field text-xs ${ringClass('condition_subheader')}`}
                    placeholder="e.g. Like new from smoke-free collection"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Key Bullet Features (1 per line)</label>
                  <textarea
                    rows={3}
                    value={form.features || ''}
                    onChange={e => handleFieldEdit('features', e.target.value)}
                    className={`input-field text-xs font-mono ${ringClass('features')}`}
                    placeholder="Hand-signed in silver paint pen&#10;Includes JSA COA card"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">Item Specifics / Specs (Key: Value)</label>
                  <textarea
                    rows={3}
                    value={form.specs || ''}
                    onChange={e => handleFieldEdit('specs', e.target.value)}
                    className={`input-field text-xs font-mono ${ringClass('specs')}`}
                    placeholder="Brand: Riddell&#10;Color: Black"
                  />
                </div>
              </div>

              {(isAutomotive || form.compatibility) && (
                <div>
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                    Vehicle / Fitment Compatibility (Make: ... / Model: Years)
                  </label>
                  <textarea
                    rows={2}
                    value={form.compatibility || ''}
                    onChange={e => handleFieldEdit('compatibility', e.target.value)}
                    className={`input-field text-xs font-mono ${ringClass('compatibility')}`}
                    placeholder="Polaris RZR XP 1000: 2019-2023"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* CARD 6: Acquisition, Landed Cost (COGS), Package Specs & Notes */}
      <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3.5">
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Receipt className="w-4 h-4 text-emerald-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Acquisition, Sourcing &amp; Landed Cost (COGS)
            </span>
          </div>
          {item?.invoice_ref && (
            <span className="text-[10px] font-mono text-slate-400">
              Invoice: {item.invoice_ref}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Source Vendor</label>
            <select
              value={form.source_vendor || ''}
              onChange={e => handleFieldEdit('source_vendor', e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('source_vendor')}`}
            >
              <option value="">Select Vendor...</option>
              {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Source Lot / Ref #</label>
            <input
              type="text"
              value={form.source_lot_ref || ''}
              onChange={e => handleFieldEdit('source_lot_ref', e.target.value)}
              className={`input-field text-xs font-mono ${ringClass('source_lot_ref')}`}
              placeholder="e.g. 13638692"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Unit / Hammer Price ($)</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
              <input
                type="number"
                step="0.01"
                value={sanitizeNumericInputDisplay(form.unit_price, 2, true)}
                onChange={e => {
                  const val = e.target.value;
                  updateField('unit_price', val);
                  const parsed = parseFloat(val);
                  const currentAddons = computeAddonCost(form);
                  const autoLanded = !isNaN(parsed)
                    ? Math.max(0, parsed + proratedNet + currentAddons).toFixed(2)
                    : '';
                  updateField('true_total_cost', autoLanded);
                }}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(form.unit_price ?? '')) updateField('unit_price', formatted);
                }}
                className="input-field text-xs pl-7 font-mono font-bold text-white bg-slate-950"
                placeholder="0.00"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-amber-300 mb-1">Total Landed COGS ($)</label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-amber-500 text-xs font-bold pointer-events-none">$</span>
              <input
                type="number"
                step="0.01"
                value={sanitizeNumericInputDisplay(form.true_total_cost, 2, true)}
                onChange={e => updateField('true_total_cost', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(form.true_total_cost ?? '')) updateField('true_total_cost', formatted);
                }}
                className="input-field text-xs pl-7 font-mono font-black text-amber-400 bg-slate-950 border-amber-500/40"
                placeholder="0.00"
              />
            </div>
          </div>
        </div>

        {/* Mobile collapsed summary pill for Prorated Breakdown */}
        <button
          type="button"
          onClick={() => setShowMobileProration(v => !v)}
          className="sm:hidden w-full flex items-center justify-between px-3 py-2 min-h-[36px] rounded-lg bg-slate-950/70 border border-slate-800 text-xs text-slate-300 cursor-pointer"
        >
          <span>Prorated Breakdown (Net: {proratedNet < 0 ? `-${fmtCurrency(Math.abs(proratedNet))}` : `+${fmtCurrency(proratedNet)}`})</span>
          {showMobileProration ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        <div className={`${showMobileProration ? 'grid' : 'hidden sm:grid'} grid-cols-2 sm:grid-cols-4 gap-2 text-xs`}>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Tax</span>
            <span className="text-xs font-semibold text-slate-200">{fmtCurrency(proratedTax)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Shipping</span>
            <span className="text-xs font-semibold text-slate-200">{fmtCurrency(proratedShip)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Discount</span>
            <span className="text-xs font-semibold text-emerald-400">-{fmtCurrency(proratedDisc)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Net Proration</span>
            <span className={`text-xs font-bold ${proratedNet < 0 ? 'text-emerald-400' : 'text-amber-300'}`}>
              {proratedNet < 0 ? `-${fmtCurrency(Math.abs(proratedNet))}` : `+${fmtCurrency(proratedNet)}`}
            </span>
          </div>
        </div>
      </div>

      {/* Package Specs & Post-Acquisition Add-On Costs */}
      <DynamicItemFields
        mode="full"
        itemType={activeItemType}
        values={form}
        highlightedKeys={recentlyAutoFilled}
        forceShowAddons={showMemorabiliaSections}
        excludeKeys={['upc']}
        activeFixGuide={activeFixGuide}
        onDismissFixGuide={onDismissFixGuide}
        onBackToReadiness={onBackToReadiness}
        onChange={(key, val) => {
          handleFieldEdit(key, val);
          if (key === 'addon_auth_cost' || key === 'addon_framing_cost' || key === 'addon_case_cost') {
            const nextAddons = computeAddonCost({ ...form, [key]: val });
            updateField('addon_cost', nextAddons);
            const baseParsed = parseFloat(form.unit_price);
            if (!isNaN(baseParsed)) {
              updateField('true_total_cost', Math.max(0, baseParsed + proratedNet + nextAddons).toFixed(2));
            }
          }
        }}
      />

      {/* Target Listing Window & Private Internal Notes */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-bold text-slate-300 mb-1.5 flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <span>Target Listing Window &amp; Seasonality</span>
            </span>
            <button
              type="button"
              onClick={() => handleFieldEdit(
                'best_listing_window',
                getSmartListingWindow(activeItemType, form.category, form.sport_genre, form.item_name)
              )}
              className="text-[10px] font-bold text-amber-400 hover:text-amber-300 cursor-pointer"
            >
              Auto-fill
            </button>
          </label>
          <input
            type="text"
            value={form.best_listing_window || ''}
            onChange={e => handleFieldEdit('best_listing_window', e.target.value)}
            className={`input-field text-xs ${ringClass('best_listing_window')}`}
            placeholder="e.g. NFL Kickoff, Playoffs, Tour Dates, Holiday"
          />
        </div>

        <div>
          <label className="block text-xs font-bold text-slate-300 mb-1.5 flex items-center justify-between">
            <span className="flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-slate-400" />
              <span>Private Internal Notes</span>
            </span>
            <span className="text-[10px] text-slate-500 font-normal">Internal only - never published</span>
          </label>
          <textarea
            rows={2}
            value={form.notes || ''}
            onChange={e => updateField('notes', e.target.value)}
            className="input-field text-xs resize-none"
            placeholder="Private framer quotes, auction house notes, reserve reminders..."
          />
        </div>
      </div>
    </div>
  );
}
