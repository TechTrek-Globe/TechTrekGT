import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  X, Copy, Check, Sparkles, ChevronDown, ChevronUp,
  Globe, Loader2, AlertCircle, CheckCircle2,
  SlidersHorizontal, ExternalLink, RotateCcw,
  ShieldCheck, ShieldAlert, DollarSign, Camera, Save, ArrowLeft
} from 'lucide-react';
import {
  generateEbayCopy,
  generateFacebookCopy,
  generateWhatnotCopy,
  generateMercariCopy,
  generateReverbCopy,
  stripInternalTrackingNotes,
  sanitizeListingHtml
} from '../utils/listingCopyGenerator';
import {
  SUPPORTED_PLATFORMS,
  PLATFORM_RULES_REGISTRY,
  getPlatformRules,
  computeUtf16Length
} from '../utils/platformListingRules';
import { ITEM_TYPES, resolveItemType, resolveDefaultItemCondition, resolveDefaultConditionNotes } from '../utils/itemCategories';
import { CLIENT_SETTABLE_ATTR_SET, normalizeConditionLabel } from '../../functions/utils/itemTypeSchema';
import {
  resolveInventoryConditionEnum,
  buildConditionPolicyOptions,
  matchConditionOption,
  pickAllowedConditionLabel,
  matchDescriptorValueId
} from '../../functions/utils/ebayConditionPolicy.js';
import { applyExtractionToForm } from '../utils/itemFormMapper';
import { cleanBrandValue } from '../utils/ebayTemplate';
import { validateSpecsAgainstCanonical } from '../utils/aiGuardrails';
import { parseAmazonProductContent } from '../utils/amazonParser';
import { getFbPickupArea, setFbPickupArea as persistFbPickupArea } from '../utils/userSettings';
import {
  fetchEbayItemSnapshot,
  fetchEbayCategoryConditions,
  fetchEbayTaxonomySuggest,
  fetchEbayTaxonomyAspects,
  fetchAmazonProduct,
  generateScopedAiListingApi,
  createEbayListingApi,
  updateItem,
  getItemPlatformListings,
  upsertItemPlatformListing,
  deleteItemPlatformListing
} from '../utils/auctionApi';
import {
  resolveLiveEbayListingId,
  mergeAspectsIntoSpecs,
  upsertSpecLine,
  resolveCategoryPathForId,
  roundTargetNet
} from '../utils/ebayEnrichment';
import {
  normalizeAspectDefs,
  coerceAspectValue,
  sanitizeAspectValues,
  findMissingRequiredAspects,
  mergeAspectPrefill,
  normalizeAspectsForPayload,
  buildPushAspectsPatch,
  resolveAspectFieldForName,
  formatEbayPublishError
} from '../utils/ebayAspectsForm';
import { resolveOutpostComparableAspects } from '../../functions/utils/ebayAspects.js';
import { ListingPricingBar } from './listing/ListingPricingBar';
import { LiveCompsMarginDrawer } from './listing/LiveCompsMarginDrawer';
import { EbayTitleBuilder } from './listing/EbayTitleBuilder';
import { EbayIntelligenceDrawer } from './listing/EbayIntelligenceDrawer';
import { CrossChannelSyncBar, TAB_TO_PLATFORM_NAME } from './listing/CrossChannelSyncBar';
import { ListingPreviewPane } from './listing/ListingPreviewPane';
import { FacebookListingPanel } from './listing/FacebookListingPanel';
import { PlatformQuickCopyPanels } from './listing/PlatformQuickCopyPanels';
import { ListingDetailsForm } from './listing/ListingDetailsForm';
import { WorkspaceAiPanel } from './listing/WorkspaceAiPanel';
import { SyncDiffModal } from './sync/SyncDiffModal';
import { ConfirmModal } from './ui/ConfirmModal';
import { getEbayPublishAction } from '../../functions/utils/syncModel.js';
import {
  AI_SCOPE_IDS,
  AI_SCOPES,
  isValidAiScope,
  buildScopeDiffEntries,
  applyScopedProposalToState,
  applyChannelTitlePick,
  buildWorkspaceDirtySnapshot
} from '../utils/aiScopes';

export const LISTING_WORKSPACE_NAME = 'Listing Workspace';
export const INITIAL_WORKSPACE_STATE = Object.freeze({
  showEditor: true,
  platform: 'ebay',
  format: 'html_preview'
});

export function resolveListingWorkspaceSession(lastSession, isOpen, item) {
  if (!isOpen || !item) {
    return {
      isNewSession: false,
      shouldInitialize: false,
      nextSession: { itemId: null, isOpen: false }
    };
  }
  const itemId = item.id ?? null;
  const isNewSession = !lastSession?.isOpen || lastSession?.itemId !== itemId;
  return {
    isNewSession,
    shouldInitialize: true,
    nextSession: { itemId, isOpen: true }
  };
}

export function isSaveAndPushEligible(item, hasPushHandler = true) {
  if (!item || !hasPushHandler) return false;
  const status = String(item.status || '').trim().toLowerCase();
  if (status === 'sold') return false;
  return getEbayPublishAction(item).mode === 'push';
}

export async function executeSaveAndPushHandoff({
  saveItem,
  buildPushPatch,
  onOpenPushPreview,
  onSaveError
}) {
  if (typeof saveItem !== 'function' || typeof onOpenPushPreview !== 'function') {
    return { ok: false, stage: 'guard', error: 'Push preview handler is unavailable.' };
  }
  let saveResult;
  try {
    saveResult = await saveItem();
  } catch (err) {
    const msg = err?.message || 'Failed to save item details.';
    if (typeof onSaveError === 'function') onSaveError(msg);
    return { ok: false, stage: 'save', error: msg };
  }
  if (!saveResult || saveResult.ok === false || !saveResult.item) {
    const msg = saveResult?.error || 'Failed to save item details.';
    return { ok: false, stage: 'save', error: msg };
  }
  const patch = typeof buildPushPatch === 'function' ? buildPushPatch(saveResult.item) : null;
  onOpenPushPreview(saveResult.item, patch);
  return { ok: true, stage: 'preview', item: saveResult.item, patch };
}

/**
 * Extracts Order ID or ASIN from an item's notes or invoice_ref.
 */
function extractAsinFromItem(item) {
  if (!item) return '';
  const searchStr = `${item.notes || ''} ${item.invoice_ref || ''} ${item.item_name || ''}`;
  const b0Match = searchStr.match(/\b(B0[A-Z0-9]{8})\b/i);
  if (b0Match) return b0Match[1].toUpperCase();
  const explicitMatch = searchStr.match(/\bASIN\s*[:#]?\s*([A-Z0-9]{10})\b/i);
  if (explicitMatch && /\d/.test(explicitMatch[1])) return explicitMatch[1].toUpperCase();
  return '';
}

const CLIENT_SETTABLE_ATTR_ALLOWLIST = CLIENT_SETTABLE_ATTR_SET;

const DRAFT_PRESERVE_KEYS = [
  'sku', 'category', 'item_subtype', 'quantity', 'best_listing_window',
  'auth_type', 'prep_status', 'framing_status', 'source_vendor', 'source_lot_ref', 'storage_location',
  'unit_price', 'true_total_cost',
  'status', 'listing_format', 'listing_status', 'platform',
  'platform_fee_pct', 'platform_flat_fee', 'est_shipping_cost', 'buyer_shipping_cost',
  'current_list_price', 'buy_it_now_price', 'floor_price', 'actual_sell_price',
  'target_margin_pct', 'ebay_promoted_rate', 'boost_pct',
  'purchase_date', 'date_acquired', 'date_listed', 'date_sold',
  'cert_verification_url', 'cert_verified', 'ebay_listing_id',
  'image_url', 'image_urls',
  'color', 'ink_color', 'signed_surface', 'signature_location', 'dimensions', 'frame_dimensions',
  'jersey_style', 'colorway', 'jersey_number', 'equipment_model', 'case_included',
  'guitar_type', 'instrument_finish', 'media_format', 'album_title', 'media_included', 'photo_finish',
  'card_year', 'card_set', 'card_number', 'parallel_serial', 'card_grade', 'auto_grade',
  'is_vinescout', 'order_id', 'etv', 'tax_cost',
  'item_type', 'upc', 'weight_oz', 'pkg_length_in', 'pkg_width_in', 'pkg_height_in',
  'addon_auth_cost', 'addon_framing_cost', 'addon_case_cost', 'addon_notes'
];

export function ListingCopyModal({
  isOpen,
  onClose,
  onBackToItemDetails,
  item,
  onListingCreated,
  onItemUpdated,
  launchedFromEdit = false,
  hasUnsavedDraft = false
}) {
  const [platform, setPlatform] = useState(INITIAL_WORKSPACE_STATE.platform);
  const [format, setFormat] = useState(INITIAL_WORKSPACE_STATE.format); // 'text' | 'html_preview' | 'html_code'
  const [copiedField, setCopiedField] = useState('');
  const [showEditor, setShowEditor] = useState(INITIAL_WORKSPACE_STATE.showEditor);
  const [showAmazonAssist, setShowAmazonAssist] = useState(false);

  // Persistence State
  const [savingItem, setSavingItem] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [showUnsavedDraftBanner, setShowUnsavedDraftBanner] = useState(false);
  const lastSessionRef = useRef({ itemId: null, isOpen: false });
  const extractedExtraRef = useRef({});
  const pendingSaveHtmlRef = useRef('');

  // Form Fields State
  const [itemType, setItemType] = useState('');
  const [title, setTitle] = useState('');
  const [brand, setBrand] = useState('');
  const [productType, setProductType] = useState('');
  const [conditionHeader, setConditionHeader] = useState('');
  const [conditionSubheader, setConditionSubheader] = useState('');
  const [condition, setCondition] = useState('Like New');
  const [features, setFeatures] = useState('');
  const [specs, setSpecs] = useState('');
  const [compatibility, setCompatibility] = useState('');
  const [description, setDescription] = useState('');
  const [includedInSale, setIncludedInSale] = useState('');
  const [shippingPolicy, setShippingPolicy] = useState('Ships securely in bubble mailer / box with tracking within 1 business day.');
  const [returnPolicy, setReturnPolicy] = useState('30-Day Returns accepted if item is in original unaltered condition.');

  // Amazon Fetch State & Smart Paste
  const [asinInput, setAsinInput] = useState('');
  const [fetchingAmazon, setFetchingAmazon] = useState(false);
  const [amazonMsg, setAmazonMsg] = useState(null);
  const [showSmartPaste, setShowSmartPaste] = useState(false);
  const [smartPasteText, setSmartPasteText] = useState('');
  
  // eBay Item Fetch State
  const [generatingReport, setGeneratingReport] = useState(false);
  const [conditionMsg, setConditionMsg] = useState(null);

  // Unified AI Panel State (Tranche 2: single Regenerate with AI control + contractual scopes)
  const [aiGeneratedMiddleSection, setAiGeneratedMiddleSection] = useState('');
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiScope, setAiScope] = useState(AI_SCOPE_IDS.DESCRIPTION_ONLY);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiPendingProposal, setAiPendingProposal] = useState(null);
  const [aiAppliedNotice, setAiAppliedNotice] = useState('');
  const [aiPickedTitles, setAiPickedTitles] = useState({});
  const aiRequestIdRef = useRef(0);

  // Per-channel custom titles (non-eBay channels; eBay uses customEbayTitle)
  const [customChannelTitles, setCustomChannelTitles] = useState({
    facebook: '',
    mercari: '',
    whatnot: '',
    reverb: ''
  });
  const [workspaceBaselineKey, setWorkspaceBaselineKey] = useState('');

  // Multi-Platform Rules & AI Listing State
  const [athlete, setAthlete] = useState('');
  const [teamOrBand, setTeamOrBand] = useState('');
  const [sportOrGenre, setSportOrGenre] = useState('');
  const [authenticator, setAuthenticator] = useState('');
  const [certNumber, setCertNumber] = useState('');
  const [inscription, setInscription] = useState('');
  const [size, setSize] = useState('');
  const [isWearable, setIsWearable] = useState(false);
  const [isCustomJersey, setIsCustomJersey] = useState(false);
  const [isPickguardSignedGuitar, setIsPickguardSignedGuitar] = useState(false);
  const [targetNet, setTargetNet] = useState('');
  const [aiPlatformPayloads, setAiPlatformPayloads] = useState({});
  const [platformAiMsg, setPlatformAiMsg] = useState(null);

  // 1-Click Publish to eBay State
  const [publishingEbay, setPublishingEbay] = useState(false);
  const [savingAndPushing, setSavingAndPushing] = useState(false);
  const [publishResult, setPublishResult] = useState(null);
  const [pushDiffOpen, setPushDiffOpen] = useState(false);
  const [pushDiffPatch, setPushDiffPatch] = useState(null);
  const [pushDiffItem, setPushDiffItem] = useState(null);
  const [republishConfirmOpen, setRepublishConfirmOpen] = useState(false);

  // Phase 2 Interactive Title & Facebook Studio State
  const [customEbayTitle, setCustomEbayTitle] = useState('');
  const [fbDeliveryMode, setFbDeliveryMode] = useState('local_and_shipping');
  const [fbPickupArea, setFbPickupArea] = useState(() => getFbPickupArea());
  const [fbCustomLocalPrice, setFbCustomLocalPrice] = useState('');
  const [fbCopyNotice, setFbCopyNotice] = useState('');

  // Phase 3 Live Pull, Taxonomy & Policy State + Monotonic Race Guards
  const [categoryConditions, setCategoryConditions] = useState(null);
  const [loadingCategoryConditions, setLoadingCategoryConditions] = useState(false);
  const [conditionPolicyMessage, setConditionPolicyMessage] = useState(null);
  const conditionPolicyReqIdRef = useRef(0);
  const conditionPolicyTimerRef = useRef(null);
  const [ebayCategoryId, setEbayCategoryId] = useState('');
  const [ebayCategoryPath, setEbayCategoryPath] = useState('');
  const [pulledImageUrl, setPulledImageUrl] = useState('');
  const [pulledImages, setPulledImages] = useState(null);
  const conditionReqIdRef = useRef(0);
  const amazonReqIdRef = useRef(0);

  // Phase 3b Condition Descriptor State (Graded 2750 / Ungraded 4000)
  const [conditionDescriptorValues, setConditionDescriptorValues] = useState({});
  const [conditionDescriptorInfo, setConditionDescriptorInfo] = useState({});
  const [cardGrade, setCardGrade] = useState('');
  const descriptorTouchedRef = useRef(new Set());
  const lastDescriptorConditionIdRef = useRef('');
  const latestEbayHtmlRef = useRef('');

  // Phase 3c Category Aspect State (required/recommended eBay Item Specifics)
  const [aspectDefs, setAspectDefs] = useState([]);
  const [aspectValues, setAspectValues] = useState({});
  const [aspectsLoading, setAspectsLoading] = useState(false);
  const [aspectsError, setAspectsError] = useState('');
  const [categorySuggestions, setCategorySuggestions] = useState([]);
  const [loadingCategorySuggest, setLoadingCategorySuggest] = useState(false);
  const aspectsReqIdRef = useRef(0);
  const aspectTouchedRef = useRef(new Set());
  const aspectClearedRef = useRef(new Set());

  // Phase 4 Cross-Channel Sync State
  const [platformListings, setPlatformListings] = useState([]);
  const [loadingPlatformListings, setLoadingPlatformListings] = useState(false);
  const [channelMeta, setChannelMeta] = useState({});
  const channelReqIdRef = useRef(0);

  // Initialize fields when item changes or modal opens
  useEffect(() => {
    const session = resolveListingWorkspaceSession(lastSessionRef.current, isOpen, item);
    lastSessionRef.current = session.nextSession;
    if (!session.shouldInitialize) return;
    let parsedAttrs = {};
    if (item.attributes) {
      try {
        parsedAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      } catch (_) {}
    }

    const initialAsin = item.asin || parsedAttrs.asin || extractAsinFromItem(item);
    const resolvedItemType = item.item_type || resolveItemType(item.category, item.item_name, Boolean(item.is_vinescout || initialAsin));
    const combinedText = `${item.item_name || ''} ${item.category || ''} ${item.notes || ''}`.toLowerCase();
    const allowsWearableDetection =
      resolvedItemType === ITEM_TYPES.AUTOGRAPHED_APPAREL ||
      resolvedItemType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR ||
      resolvedItemType === ITEM_TYPES.GENERAL_RESALE;
    const detectedWearable = allowsWearableDetection && /\b(jersey|shirt|t-shirt|hoodie|jacket|hat|cap|shoes|sneakers|boots)\b/.test(combinedText);
    const detectedCustomJersey = resolvedItemType === ITEM_TYPES.AUTOGRAPHED_APPAREL && /\bcustom\b/.test(combinedText) && /\bjersey\b/.test(combinedText);
    const detectedPickguard =
      (resolvedItemType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT || resolvedItemType === ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO) &&
      /\b(pickguard|pick guard)\b/.test(combinedText) && /\bguitar\b/.test(combinedText);

    setItemType(resolvedItemType);
    setAsinInput(initialAsin);

    extractedExtraRef.current = {};
    setTitle(item.item_name || '');
    setBrand(item.brand || parsedAttrs.brand || '');
    setProductType(item.category && item.category !== 'General' ? item.category : (parsedAttrs.category || ''));
    const resolvedCond = normalizeConditionLabel(
      item.item_condition || item.condition || parsedAttrs.condition || resolveDefaultItemCondition(item) || 'Like New'
    ) || 'Like New';
    const isStrictBrandNew = /^(?:new|brand new|new \/ unopened)$/i.test(resolvedCond.trim());
    setCondition(resolvedCond);
    setConditionHeader(parsedAttrs.condition_header || (isStrictBrandNew ? 'BRAND NEW IN ORIGINAL UNOPENED BOX' : ''));
    setConditionSubheader(item.condition_notes || parsedAttrs.condition_subheader || (isStrictBrandNew ? 'Never installed or used' : resolveDefaultConditionNotes(item)));
    setFeatures(Array.isArray(parsedAttrs.features) ? parsedAttrs.features.join('\n') : (parsedAttrs.features || ''));
    const existingSpecs = typeof parsedAttrs.specs === 'object' && parsedAttrs.specs
      ? Object.entries(parsedAttrs.specs).map(([k, v]) => `${k}: ${v}`).join('\n')
      : (parsedAttrs.specs || '');
    if (existingSpecs) {
      setSpecs(existingSpecs);
    } else {
      const autoSpecLines = [
        item.framing_status ? `Display / Framing: ${item.framing_status}` : null,
        parsedAttrs.frame_dimensions ? `Frame Dimensions: ${parsedAttrs.frame_dimensions}` : null,
        parsedAttrs.dimensions ? `Dimensions: ${parsedAttrs.dimensions}` : null,
        (parsedAttrs.color || parsedAttrs.colorway) ? `Color: ${parsedAttrs.color || parsedAttrs.colorway}` : null,
        parsedAttrs.ink_color ? `Ink Color: ${parsedAttrs.ink_color}` : null,
        parsedAttrs.signed_surface ? `Signed Surface: ${parsedAttrs.signed_surface}` : null,
        parsedAttrs.signature_location ? `Signature Location: ${parsedAttrs.signature_location}` : null,
        parsedAttrs.jersey_style ? `Jersey Style: ${parsedAttrs.jersey_style}` : null,
        parsedAttrs.jersey_number ? `Jersey Number: ${parsedAttrs.jersey_number}` : null,
        parsedAttrs.equipment_model ? `Equipment Model: ${parsedAttrs.equipment_model}` : null,
        parsedAttrs.guitar_type ? `Guitar Type: ${parsedAttrs.guitar_type}` : null,
        parsedAttrs.instrument_finish ? `Instrument Finish: ${parsedAttrs.instrument_finish}` : null,
        parsedAttrs.media_format ? `Media Format: ${parsedAttrs.media_format}` : null,
        parsedAttrs.album_title ? `Album Title: ${parsedAttrs.album_title}` : null,
        parsedAttrs.photo_finish ? `Photo Finish: ${parsedAttrs.photo_finish}` : null,
        parsedAttrs.card_year ? `Card Year: ${parsedAttrs.card_year}` : null,
        parsedAttrs.card_set ? `Card Set: ${parsedAttrs.card_set}` : null,
        parsedAttrs.card_number ? `Card Number: ${parsedAttrs.card_number}` : null,
        parsedAttrs.parallel_serial ? `Parallel / Serial: ${parsedAttrs.parallel_serial}` : null,
        parsedAttrs.card_grade ? `Card Grade: ${parsedAttrs.card_grade}` : null,
        parsedAttrs.auto_grade ? `Auto Grade: ${parsedAttrs.auto_grade}` : null,
        parsedAttrs.case_included ? 'Case / Display Included: Yes' : null,
        item.auth_type ? `Authentication Tier: ${item.auth_type}` : null,
        parsedAttrs.upc ? `UPC: ${parsedAttrs.upc}` : null,
        parsedAttrs.ean ? `EAN: ${parsedAttrs.ean}` : null
      ].filter(Boolean);
      setSpecs(autoSpecLines.join('\n'));
    }
    setCompatibility(parsedAttrs.compatibility || '');
    setDescription(stripInternalTrackingNotes(item.condition_notes || item.notes || resolveDefaultConditionNotes(item) || ''));
    const bundleList = Array.isArray(item.bundle_children) ? item.bundle_children : [];
    const autoBundleIncluded = bundleList.length > 0
      ? `Bundle includes: ${[item.item_name, ...bundleList.map(b => b.item_name)].filter(Boolean).join(' + ')}`
      : '';
    setIncludedInSale(parsedAttrs.included_in_sale || autoBundleIncluded);
    setAthlete(item.athlete_person || parsedAttrs.athlete_person || '');
    setTeamOrBand(item.team_or_band || parsedAttrs.team_or_band || '');
    setSportOrGenre(item.sport_genre || parsedAttrs.sport_genre || (item.category && item.category !== 'General' ? item.category : ''));
    setAuthenticator(item.authenticator || parsedAttrs.authenticator || '');
    setCertNumber(item.cert_number || parsedAttrs.cert_number || '');
    setCardGrade(String(item.card_grade || parsedAttrs.card_grade || ''));
    setInscription(item.inscription || parsedAttrs.inscription || '');
    setSize(item.size || parsedAttrs.size || '');
    setIsWearable(Boolean(item.is_wearable ?? parsedAttrs.is_wearable ?? detectedWearable));
    setIsCustomJersey(Boolean(item.is_custom_jersey ?? parsedAttrs.is_custom_jersey ?? detectedCustomJersey));
    setIsPickguardSignedGuitar(Boolean(item.is_pickguard_guitar ?? parsedAttrs.is_pickguard_guitar ?? detectedPickguard));
    const seedPrice = item.target_net ?? parsedAttrs.target_net ?? item.min_sell_price ?? item.suggested_list_price ?? item.current_list_price ?? item.unit_price ?? '';
    setTargetNet(seedPrice ? String(roundTargetNet(seedPrice)) : '');
    setAiGeneratedMiddleSection(parsedAttrs.ai_middle_section || '');
    setEbayCategoryId(String(item.category_id || parsedAttrs.category_id || ''));
    setEbayCategoryPath(String(item.category_path || parsedAttrs.category_path || ''));
    setShippingPolicy(parsedAttrs.shipping_policy || 'Ships securely in bubble mailer / box with tracking within 1 business day.');
    setReturnPolicy(parsedAttrs.return_policy || '30-Day Returns accepted if item is in original unaltered condition.');
    const initialChannelMeta = parsedAttrs.channel_meta && typeof parsedAttrs.channel_meta === 'object'
      ? parsedAttrs.channel_meta
      : {};
    const initialCustomChannelTitles = {
      facebook: String(initialChannelMeta.facebook?.custom_title || ''),
      mercari: String(initialChannelMeta.mercari?.custom_title || ''),
      whatnot: String(initialChannelMeta.whatnot?.custom_title || ''),
      reverb: String(initialChannelMeta.reverb?.custom_title || '')
    };
    setChannelMeta(initialChannelMeta);
    setCustomChannelTitles(initialCustomChannelTitles);
    const persistedDescriptors = parsedAttrs.condition_descriptors && typeof parsedAttrs.condition_descriptors === 'object'
      ? parsedAttrs.condition_descriptors
      : {};
    const persistedDescriptorValues = persistedDescriptors.values && typeof persistedDescriptors.values === 'object'
      ? { ...persistedDescriptors.values }
      : {};
    const persistedDescriptorInfo = persistedDescriptors.additional_info && typeof persistedDescriptors.additional_info === 'object'
      ? { ...persistedDescriptors.additional_info }
      : {};
    setConditionDescriptorValues(persistedDescriptorValues);
    setConditionDescriptorInfo(persistedDescriptorInfo);
    descriptorTouchedRef.current = new Set();
    lastDescriptorConditionIdRef.current = String(persistedDescriptors.condition_id || '');
    const persistedAspects = parsedAttrs.ebay_aspects && typeof parsedAttrs.ebay_aspects === 'object' && !Array.isArray(parsedAttrs.ebay_aspects)
      ? parsedAttrs.ebay_aspects
      : {};
    const hydratedAspectValues = {};
    for (const [name, raw] of Object.entries(persistedAspects)) {
      const list = (Array.isArray(raw) ? raw : [raw]).map(v => String(v == null ? '' : v).trim()).filter(Boolean);
      if (list.length === 0) continue;
      hydratedAspectValues[name] = list.length === 1 ? list[0] : list;
    }
    setAspectValues(hydratedAspectValues);
    aspectTouchedRef.current = new Set();
    aspectClearedRef.current = new Set(
      (Array.isArray(parsedAttrs.ebay_aspects_cleared) ? parsedAttrs.ebay_aspects_cleared : [])
        .map(k => String(k || '').trim())
        .filter(Boolean)
    );
    const { isNewSession } = session;
    if (isNewSession) {
      setShowEditor(INITIAL_WORKSPACE_STATE.showEditor);
      setPlatform(INITIAL_WORKSPACE_STATE.platform);
      setFormat(INITIAL_WORKSPACE_STATE.format);
      setAiPlatformPayloads({});
      setPlatformAiMsg(null);
      setAmazonMsg(null);
      setConditionMsg(null);
      setSmartPasteText('');
      setShowSmartPaste(false);
      aiRequestIdRef.current += 1;
      setAiPanelOpen(false);
      setAiScope(AI_SCOPE_IDS.DESCRIPTION_ONLY);
      setAiRunning(false);
      setAiError('');
      setAiPendingProposal(null);
      setAiAppliedNotice('');
      setAiPickedTitles({});
      setPublishingEbay(false);
      setSavingAndPushing(false);
      setPublishResult(null);
      setPushDiffOpen(false);
      setPushDiffPatch(null);
      setPushDiffItem(null);
      setSavingItem(false);
      setSaveSuccess(false);
      setSaveError('');
      const initialEbayCustomTitle = parsedAttrs.ebay_title ? String(parsedAttrs.ebay_title) : '';
      setCustomEbayTitle(initialEbayCustomTitle);
      setWorkspaceBaselineKey(buildWorkspaceDirtySnapshot({
        title: item.item_name || '',
        brand: item.brand || parsedAttrs.brand || '',
        productType: item.category && item.category !== 'General' ? item.category : (parsedAttrs.category || ''),
        condition: resolvedCond,
        conditionHeader: parsedAttrs.condition_header || (isStrictBrandNew ? 'BRAND NEW IN ORIGINAL UNOPENED BOX' : ''),
        conditionSubheader: item.condition_notes || parsedAttrs.condition_subheader || (isStrictBrandNew ? 'Never installed or used' : resolveDefaultConditionNotes(item)),
        features: Array.isArray(parsedAttrs.features) ? parsedAttrs.features.join('\n') : (parsedAttrs.features || ''),
        specs: existingSpecs || [
          item.framing_status ? `Display / Framing: ${item.framing_status}` : null,
          parsedAttrs.frame_dimensions ? `Frame Dimensions: ${parsedAttrs.frame_dimensions}` : null,
          parsedAttrs.dimensions ? `Dimensions: ${parsedAttrs.dimensions}` : null,
          (parsedAttrs.color || parsedAttrs.colorway) ? `Color: ${parsedAttrs.color || parsedAttrs.colorway}` : null,
          parsedAttrs.ink_color ? `Ink Color: ${parsedAttrs.ink_color}` : null,
          parsedAttrs.signed_surface ? `Signed Surface: ${parsedAttrs.signed_surface}` : null,
          parsedAttrs.signature_location ? `Signature Location: ${parsedAttrs.signature_location}` : null,
          parsedAttrs.jersey_style ? `Jersey Style: ${parsedAttrs.jersey_style}` : null,
          parsedAttrs.jersey_number ? `Jersey Number: ${parsedAttrs.jersey_number}` : null,
          parsedAttrs.equipment_model ? `Equipment Model: ${parsedAttrs.equipment_model}` : null,
          parsedAttrs.guitar_type ? `Guitar Type: ${parsedAttrs.guitar_type}` : null,
          parsedAttrs.instrument_finish ? `Instrument Finish: ${parsedAttrs.instrument_finish}` : null,
          parsedAttrs.media_format ? `Media Format: ${parsedAttrs.media_format}` : null,
          parsedAttrs.album_title ? `Album Title: ${parsedAttrs.album_title}` : null,
          parsedAttrs.photo_finish ? `Photo Finish: ${parsedAttrs.photo_finish}` : null,
          parsedAttrs.card_year ? `Card Year: ${parsedAttrs.card_year}` : null,
          parsedAttrs.card_set ? `Card Set: ${parsedAttrs.card_set}` : null,
          parsedAttrs.card_number ? `Card Number: ${parsedAttrs.card_number}` : null,
          parsedAttrs.parallel_serial ? `Parallel / Serial: ${parsedAttrs.parallel_serial}` : null,
          parsedAttrs.card_grade ? `Card Grade: ${parsedAttrs.card_grade}` : null,
          parsedAttrs.auto_grade ? `Auto Grade: ${parsedAttrs.auto_grade}` : null,
          parsedAttrs.case_included ? 'Case / Display Included: Yes' : null,
          item.auth_type ? `Authentication Tier: ${item.auth_type}` : null,
          parsedAttrs.upc ? `UPC: ${parsedAttrs.upc}` : null,
          parsedAttrs.ean ? `EAN: ${parsedAttrs.ean}` : null
        ].filter(Boolean).join('\n'),
        compatibility: parsedAttrs.compatibility || '',
        description: stripInternalTrackingNotes(item.condition_notes || item.notes || resolveDefaultConditionNotes(item) || ''),
        includedInSale: parsedAttrs.included_in_sale || autoBundleIncluded,
        aiGeneratedMiddleSection: parsedAttrs.ai_middle_section || '',
        customEbayTitle: initialEbayCustomTitle,
        customChannelTitles: initialCustomChannelTitles,
        aiPlatformPayloads: {}
      }));
      setFbCustomLocalPrice('');
      setFbCopyNotice('');
      setPulledImageUrl('');
      setPulledImages(null);
      setCategoryConditions(null);
      setLoadingCategoryConditions(false);
      setConditionPolicyMessage(null);
      setConditionDescriptorValues(persistedDescriptorValues);
      setConditionDescriptorInfo(persistedDescriptorInfo);
      descriptorTouchedRef.current = new Set();
      lastDescriptorConditionIdRef.current = String(persistedDescriptors.condition_id || '');
      setAspectDefs([]);
      setAspectsLoading(false);
      setAspectsError('');
      setCategorySuggestions([]);
      setAspectValues(hydratedAspectValues);
      aspectTouchedRef.current = new Set();
    }
  }, [item, isOpen]);

  useEffect(() => {
    setShowUnsavedDraftBanner(Boolean(isOpen && hasUnsavedDraft));
  }, [isOpen, hasUnsavedDraft]);

  useEffect(() => {
    if (!isOpen || !item?.id) return;
    const reqId = ++channelReqIdRef.current;
    setLoadingPlatformListings(true);
    getItemPlatformListings(item.id)
      .then(res => {
        if (reqId !== channelReqIdRef.current) return;
        setPlatformListings(Array.isArray(res?.listings) ? res.listings : []);
      })
      .catch(() => {
        if (reqId !== channelReqIdRef.current) return;
        setPlatformListings([]);
      })
      .finally(() => {
        if (reqId === channelReqIdRef.current) {
          setLoadingPlatformListings(false);
        }
      });
  }, [isOpen, item?.id]);

  // Category-aware eBay condition policy (Sell Metadata get_item_condition_policies).
  // Debounced 300ms, guarded by a monotonic request id, and fail-open to null on error.
  useEffect(() => {
    const cleanCategoryId = String(ebayCategoryId || '').trim();
    if (!isOpen || !/^\d{1,14}$/.test(cleanCategoryId)) {
      setCategoryConditions(null);
      setLoadingCategoryConditions(false);
      setConditionPolicyMessage(null);
      return undefined;
    }
    const reqId = ++conditionPolicyReqIdRef.current;
    setLoadingCategoryConditions(true);
    setConditionPolicyMessage(null);
    if (conditionPolicyTimerRef.current) clearTimeout(conditionPolicyTimerRef.current);
    conditionPolicyTimerRef.current = setTimeout(() => {
      fetchEbayCategoryConditions(cleanCategoryId)
        .then(firstRes => {
          // Self-heal a cached transient empty fallback with one forced refresh. Categories with
          // policy_not_required (204 or explicit empty policy) are stable and never retried.
          if (firstRes && firstRes.fallback === true && firstRes.policy_not_required !== true) {
            return fetchEbayCategoryConditions(cleanCategoryId, { force: true }).catch(() => firstRes);
          }
          return firstRes;
        })
        .then(res => {
          if (reqId !== conditionPolicyReqIdRef.current) return;
          setCategoryConditions(res && typeof res === 'object' ? res : null);
          const resolvedPath = resolveCategoryPathForId(cleanCategoryId, { conditions: res });
          if (resolvedPath) {
            setEbayCategoryPath(prev => (!prev || (!prev.includes(' > ') && resolvedPath.includes(' > '))) ? resolvedPath : prev);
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
    return () => {
      if (conditionPolicyTimerRef.current) clearTimeout(conditionPolicyTimerRef.current);
    };
  }, [isOpen, ebayCategoryId, item?.id]);

  // Guardrail snapshot used for aspect prefill. Reads the current modal form fields first, then
  // the item record columns and attributes, so prefill works before and after a save.
  const aspectItemFieldState = useMemo(() => {
    let parsedAttrs = {};
    try {
      parsedAttrs = item?.attributes
        ? (typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes)
        : {};
    } catch (_) {}
    return {
      athlete: athlete || item?.athlete_person || parsedAttrs.athlete_person || '',
      team_or_band: teamOrBand || item?.team_or_band || parsedAttrs.team_or_band || '',
      sport_genre: sportOrGenre || item?.sport_genre || parsedAttrs.sport_genre || '',
      authenticator: authenticator || item?.authenticator || parsedAttrs.authenticator || '',
      cert_number: certNumber || item?.cert_number || parsedAttrs.cert_number || '',
      inscription: inscription || item?.inscription || parsedAttrs.inscription || '',
      size: size || item?.size || parsedAttrs.size || '',
      brand: brand || item?.brand || parsedAttrs.brand || '',
      color: item?.color || parsedAttrs.color || parsedAttrs.colorway || '',
      jersey_number: item?.jersey_number || parsedAttrs.jersey_number || '',
      card_set: item?.card_set || parsedAttrs.card_set || '',
      card_year: item?.card_year || parsedAttrs.card_year || '',
      card_number: item?.card_number || parsedAttrs.card_number || '',
      parallel_serial: item?.parallel_serial || parsedAttrs.parallel_serial || '',
      specs: specs || '',
      isCustomJersey: Boolean(isCustomJersey),
      isPickguardSignedGuitar: Boolean(isPickguardSignedGuitar)
    };
  }, [item, athlete, teamOrBand, sportOrGenre, authenticator, certNumber, inscription, size, brand, specs, isCustomJersey, isPickguardSignedGuitar]);

  // Category-aware eBay Item Specifics (Taxonomy get_item_aspects_for_category).
  // Guarded by a monotonic request id; untouched values prefill from persisted aspects,
  // specs lines, then Outpost item fields. User-typed values never get overwritten.
  useEffect(() => {
    const cleanCategoryId = String(ebayCategoryId || '').trim();
    if (!isOpen || !/^\d{1,14}$/.test(cleanCategoryId)) {
      setAspectDefs([]);
      setAspectsLoading(false);
      setAspectsError('');
      return undefined;
    }
    const reqId = ++aspectsReqIdRef.current;
    let cancelled = false;
    setAspectsLoading(true);
    setAspectsError('');

    fetchEbayTaxonomyAspects(cleanCategoryId)
      .then(res => {
        if (cancelled || reqId !== aspectsReqIdRef.current) return;
        const defs = normalizeAspectDefs(res?.required, res?.recommended);
        setAspectDefs(defs);
        const resolvedAspectPath = resolveCategoryPathForId(cleanCategoryId, { aspects: res });
        if (resolvedAspectPath) {
          setEbayCategoryPath(prev => (!prev || (!prev.includes(' > ') && resolvedAspectPath.includes(' > '))) ? resolvedAspectPath : prev);
        }
        setAspectValues(prev => mergeAspectPrefill(defs, {
          existing: prev,
          specs: specs || '',
          itemState: aspectItemFieldState,
          isTouched: name => aspectTouchedRef.current.has(name),
          clearedKeys: aspectClearedRef.current
        }));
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, ebayCategoryId, item?.id]);

  // Re-run the untouched aspect prefill when the taxonomy defs finish loading or the guardrail
  // fields hydrate, so a manual leaf id entry and late field edits both land in the inputs.
  useEffect(() => {
    if (!isOpen || aspectDefs.length === 0) return;
    setAspectValues(prev => mergeAspectPrefill(aspectDefs, {
      existing: prev,
      specs: specs || '',
      itemState: aspectItemFieldState,
      touched: aspectTouchedRef.current,
      clearedKeys: aspectClearedRef.current
    }));
  }, [isOpen, aspectDefs, aspectItemFieldState, specs]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Persist all user-edited listing fields directly to the item in SQLite D1
  const handleChangeCategory = (categoryId, categoryPath = '') => {
    const cleanId = String(categoryId || '').trim();
    setEbayCategoryId(cleanId);
    setEbayCategoryPath(resolveCategoryPathForId(cleanId, {
      categoryPath,
      currentCategoryId: ebayCategoryId,
      currentCategoryPath: ebayCategoryPath,
      suggestions: categorySuggestions
    }));
  };

  const handleSuggestCategory = async (queryText = '') => {
    const query = String(queryText || title || '').trim();
    if (!query) return;
    setLoadingCategorySuggest(true);
    setCategorySuggestions([]);
    try {
      const res = await fetchEbayTaxonomySuggest(query);
      const list = Array.isArray(res?.suggestions) ? res.suggestions : [];
      setCategorySuggestions(list.slice(0, 8));
    } catch (_) {
      setCategorySuggestions([]);
    } finally {
      setLoadingCategorySuggest(false);
    }
  };

  const handleChangeAspect = (name, rawValue) => {
    const cleanName = String(name || '').trim();
    if (!cleanName) return;
    const def = aspectDefs.find(d => d.name === cleanName) || null;
    const coerced = def ? coerceAspectValue(def, rawValue) : rawValue;
    const empty = Array.isArray(coerced)
      ? coerced.length === 0
      : !String(coerced == null ? '' : coerced).trim();
    aspectTouchedRef.current.add(cleanName);
    if (empty) aspectClearedRef.current.add(cleanName);
    else aspectClearedRef.current.delete(cleanName);
    setAspectValues(prev => {
      const next = { ...(prev || {}) };
      if (empty) delete next[cleanName];
      else next[cleanName] = coerced;
      return next;
    });
  };

  const handleSaveItem = async () => {
    if (!item?.id) return { ok: false, error: 'Missing item ID.' };
    setSavingItem(true);
    setSaveError('');
    setSaveSuccess(false);

    try {
      let existingAttrs = {};
      if (item.attributes) {
        try {
          existingAttrs = typeof item.attributes === 'string'
            ? JSON.parse(item.attributes)
            : (item.attributes || {});
        } catch (_) {}
      }

      // Phase 3c: taxonomy aspects persist in attributes.ebay_aspects and publish via the
      // Inventory API aspects object. User specs and description text are never rewritten.
      // Matching Outpost item fields write back only for values the user actually edited.
      const cleanAspectValues = aspectDefs.length > 0 ? sanitizeAspectValues(aspectDefs, aspectValues) : {};
      const aspectFieldWriteBack = {};
      const aspectAttrWriteBack = {};
      if (aspectDefs.length > 0) {
        const topLevelAspectFields = ['athlete_person', 'team_or_band', 'authenticator', 'cert_number', 'inscription', 'size', 'brand'];
        for (const [name, raw] of Object.entries(cleanAspectValues)) {
          if (!aspectTouchedRef.current.has(name)) continue;
          const field = resolveAspectFieldForName(name);
          if (!field) continue;
          if (field === 'brand' && (isCustomJersey || isPickguardSignedGuitar)) continue;
          const value = (Array.isArray(raw) ? raw.join(', ') : String(raw == null ? '' : raw)).trim();
          if (!value) continue;
          if (topLevelAspectFields.includes(field)) aspectFieldWriteBack[field] = value;
          else aspectAttrWriteBack[field] = value;
        }
      }

      // AI-004: client-side mirror of canonical specs check (blocks save on divergent cert/team/player/brand/condition)
      if (specs && specs.trim()) {
        const specsCheck = validateSpecsAgainstCanonical(specs, {
          cert_number: certNumber?.trim() || item.cert_number || '',
          team_or_band: teamOrBand?.trim() || item.team_or_band || '',
          athlete_person: athlete?.trim() || item.athlete_person || '',
          brand: cleanBrandValue(brand?.trim() || item.brand || ''),
          item_condition: condition?.trim() || item.item_condition || ''
        });
        if (!specsCheck.ok) {
          const msg = `Specs conflict with canonical record fields: ${specsCheck.conflicts.map(c => c.message).join(' ')}`;
          setSaveError(msg);
          setSavingItem(false);
          return { ok: false, error: msg };
        }
      }

      const listingFields = {
        item_name: title?.trim() || item.item_name,
        item_type: itemType || item.item_type || undefined,
        category: productType?.trim() || item.category || null,
        brand: brand?.trim() || null,
        athlete_person: athlete?.trim() || null,
        team_or_band: teamOrBand?.trim() || null,
        sport_genre: sportOrGenre?.trim() || null,
        authenticator: authenticator?.trim() || null,
        cert_number: certNumber?.trim() || null,
        inscription: inscription?.trim() || null,
        size: size?.trim() || null,
        is_wearable: Boolean(isWearable),
        is_custom_jersey: Boolean(isCustomJersey),
        is_pickguard_guitar: Boolean(isPickguardSignedGuitar),
        target_net: (targetNet !== '' && targetNet != null && !isNaN(Number(targetNet))) ? roundTargetNet(targetNet) : null,
        asin: asinInput?.trim() || null,
        item_condition: condition?.trim() || null,
        condition_notes: conditionSubheader?.trim() || null,
        condition_header: conditionHeader?.trim() || null,
        condition_subheader: conditionSubheader?.trim() || null,
        features: features?.trim() || null,
        specs: specs?.trim() || null,
        model: item.model ?? existingAttrs.model ?? null,
        included_in_sale: includedInSale?.trim() || null,
        ai_middle_section: aiGeneratedMiddleSection?.trim() || null,
        ebay_title: customEbayTitle.trim() || null,
        notes: description?.trim() || item.notes || null
      };

      const preservedDraftFields = {};
      for (const key of DRAFT_PRESERVE_KEYS) {
        if (item[key] !== undefined) {
          preservedDraftFields[key] = item[key];
        }
      }
      if (pulledImageUrl) {
        preservedDraftFields.image_url = pulledImageUrl;
      }
      if (Array.isArray(pulledImages) && pulledImages.length > 0) {
        preservedDraftFields.image_urls = pulledImages;
      }

      const rawEbayHtmlOverride = pendingSaveHtmlRef.current;
      pendingSaveHtmlRef.current = '';
      const fallbackEbayHtml = latestEbayHtmlRef.current || aiPlatformPayloads?.ebay?.payload?.description_html || '';
      const sanitizedEbayDescription = rawEbayHtmlOverride
        ? sanitizeListingHtml(rawEbayHtmlOverride)
        : (fallbackEbayHtml ? sanitizeListingHtml(fallbackEbayHtml) : '');

      const nextChannelMeta = { ...(channelMeta || {}) };
      for (const chKey of ['facebook', 'mercari', 'whatnot', 'reverb']) {
        const customTitleVal = String(customChannelTitles?.[chKey] || '').trim();
        if (customTitleVal) {
          nextChannelMeta[chKey] = { ...(nextChannelMeta[chKey] || {}), custom_title: customTitleVal };
        } else if (nextChannelMeta[chKey] && Object.prototype.hasOwnProperty.call(nextChannelMeta[chKey], 'custom_title')) {
          const copy = { ...nextChannelMeta[chKey] };
          delete copy.custom_title;
          if (Object.keys(copy).length > 0) nextChannelMeta[chKey] = copy;
          else delete nextChannelMeta[chKey];
        }
      }

      const mergedAttributes = {
        ...existingAttrs,
        brand: listingFields.brand,
        team_or_band: listingFields.team_or_band,
        inscription: listingFields.inscription,
        size: listingFields.size,
        is_wearable: listingFields.is_wearable,
        is_custom_jersey: listingFields.is_custom_jersey,
        is_pickguard_guitar: listingFields.is_pickguard_guitar,
        target_net: listingFields.target_net,
        asin: listingFields.asin ? String(listingFields.asin).trim().toUpperCase() : null,
        condition_header: listingFields.condition_header,
        condition_subheader: listingFields.condition_subheader,
        features: listingFields.features,
        specs: listingFields.specs,
        compatibility: compatibility?.trim() || null,
        model: listingFields.model,
        included_in_sale: listingFields.included_in_sale,
        ai_middle_section: listingFields.ai_middle_section,
        ebay_title: listingFields.ebay_title,
        ...(sanitizedEbayDescription ? { ebay_description: sanitizedEbayDescription } : {}),
        category_id: ebayCategoryId?.trim() || null,
        category_path: ebayCategoryPath?.trim() || null,
        shipping_policy: shippingPolicy?.trim() || null,
        return_policy: returnPolicy?.trim() || null,
        channel_meta: Object.keys(nextChannelMeta).length > 0 ? nextChannelMeta : null,
        ...(extractedExtraRef.current || {})
      };

      if (conditionDescriptorDefs.length > 0) {
        mergedAttributes.condition_descriptors = conditionDescriptorPayload;
        mergedAttributes.condition_descriptor_required_ids = requiredDescriptorIds;
      } else if (policyOptions.length > 0) {
        mergedAttributes.condition_descriptors = null;
        delete mergedAttributes.condition_descriptor_required_ids;
      } else {
        delete mergedAttributes.condition_descriptors;
        delete mergedAttributes.condition_descriptor_required_ids;
      }

      Object.assign(mergedAttributes, aspectAttrWriteBack);
      if (aspectDefs.length > 0) {
        Object.assign(mergedAttributes, normalizeAspectsForPayload(
          cleanAspectValues,
          aspectDefs.filter(def => def.required).map(def => def.name)
        ));
      }
      mergedAttributes.ebay_aspects_cleared = aspectClearedRef.current.size > 0
        ? Array.from(aspectClearedRef.current)
        : null;

      const settableAttributes = {};
      for (const [k, v] of Object.entries(mergedAttributes)) {
        if (CLIENT_SETTABLE_ATTR_ALLOWLIST.has(k)) {
          settableAttributes[k] = v;
        }
      }

      const extraTopLevel = {};
      for (const topKey of ['item_subtype', 'auth_type', 'cert_verification_url', 'framing_status', 'source_vendor', 'best_listing_window']) {
        if (extractedExtraRef.current?.[topKey]) {
          extraTopLevel[topKey] = extractedExtraRef.current[topKey];
        }
      }

      const payload = {
        ...preservedDraftFields,
        ...extraTopLevel,
        ...listingFields,
        ...aspectFieldWriteBack,
        attributes: settableAttributes
      };

      const res = await updateItem(item.id, payload);
      setSaveSuccess(true);
      setShowUnsavedDraftBanner(false);
      setAiAppliedNotice('');
      setWorkspaceBaselineKey(buildWorkspaceDirtySnapshot({
        title,
        brand,
        productType,
        condition,
        conditionHeader,
        conditionSubheader,
        features,
        specs,
        compatibility,
        description,
        includedInSale,
        aiGeneratedMiddleSection,
        customEbayTitle,
        customChannelTitles,
        aiPlatformPayloads
      }));
      const updatedItem = {
        ...item,
        ...preservedDraftFields,
        ...listingFields,
        attributes: mergedAttributes,
        ...(res?.item || res || {})
      };
      if (onItemUpdated) {
        onItemUpdated(updatedItem);
      }
      setTimeout(() => setSaveSuccess(false), 3500);
      return { ok: true, item: updatedItem };
    } catch (err) {
      const errMsg = err.message || 'Failed to save item details.';
      setSaveError(errMsg);
      return { ok: false, error: errMsg };
    } finally {
      setSavingItem(false);
    }
  };

  // Apply parsed product content to form fields
  const applyParsedDetails = (parsed) => {
    let populatedCount = 0;
    if (parsed.title) { setTitle(parsed.title); populatedCount++; }
    if (parsed.brand) { setBrand(parsed.brand); populatedCount++; }
    if (parsed.category && parsed.category !== 'Other') { setProductType(parsed.category); populatedCount++; }
    if (parsed.features && parsed.features.length > 0) {
      setFeatures(parsed.features.join('\n'));
      populatedCount++;
    }
    if (parsed.specs && Object.keys(parsed.specs).length > 0) {
      setSpecs(Object.entries(parsed.specs).map(([k, v]) => `${k}: ${v}`).join('\n'));
      populatedCount++;
    }
    if (parsed.description) {
      setDescription(parsed.description);
      populatedCount++;
    }
    return populatedCount;
  };

  // Handle Client-Side Smart Paste Extraction
  const handleExtractFromSmartPaste = (customText) => {
    const textToProcess = (customText !== undefined ? customText : smartPasteText).trim();
    if (!textToProcess) {
      setAmazonMsg({ type: 'warning', text: 'Please paste text or HTML from the Amazon product page first.' });
      return;
    }

    const parsed = parseAmazonProductContent(textToProcess);
    const count = applyParsedDetails(parsed);

    if (count > 0) {
      setAmazonMsg({
        type: 'success',
        text: `Smart Paste extracted ${count} detail fields (Title, Brand, Specs & Bullets) successfully!`
      });
      setSmartPasteText('');
      setShowSmartPaste(false);
    } else {
      setAmazonMsg({
        type: 'warning',
        text: 'Could not auto-detect standard Amazon patterns. You can edit the form fields manually.'
      });
    }
  };

  // Handle Fetching Amazon Product Details (monotonic race-guarded)
  const handleFetchAmazon = async (overrideInput) => {
    const query = (overrideInput || asinInput || '').trim();
    if (!query) {
      setAmazonMsg({ type: 'warning', text: 'Please enter an Amazon URL, ASIN, or Order ID.' });
      return;
    }
    const reqId = ++amazonReqIdRef.current;
    setFetchingAmazon(true);
    setAmazonMsg(null);
    try {
      const data = await fetchAmazonProduct(query);
      if (reqId !== amazonReqIdRef.current) return;
      if (data.error === 'AMAZON_BLOCKED' || data.success === false || data.error) {
        setShowSmartPaste(true);
        if (data.error === 'AMAZON_BLOCKED' || (data.message && data.message.toLowerCase().includes('bot protection'))) {
          setAmazonMsg({
            type: 'warning',
            text: 'Amazon bot check triggered. Click "Open on Amazon ↗", copy the page text, and paste into Smart Paste below!'
          });
        } else {
          setAmazonMsg({
            type: 'error',
            text: data.message || data.error || 'Failed to fetch details from Amazon. Use Smart Paste below.'
          });
        }
        return;
      }

      // Populate scraped data into state
      applyParsedDetails(data);
      setAmazonMsg({
        type: 'success',
        text: `Successfully imported product details from Amazon for ASIN ${data.asin || query}!`
      });
    } catch (err) {
      if (reqId !== amazonReqIdRef.current) return;
      setShowSmartPaste(true);
      setAmazonMsg({
        type: 'error',
        text: 'Network error connecting to Amazon scraper. Use Smart Paste below.'
      });
    } finally {
      if (reqId === amazonReqIdRef.current) {
        setFetchingAmazon(false);
      }
    }
  };

  // Handle Fetching eBay Item Details for Condition Report (prioritizes item.ebay_listing_id with Inventory API fallback)
  const handleAutoGenerateCondition = async () => {
    setConditionMsg(null);
    const resolvedId = resolveLiveEbayListingId(item, asinInput);
    if (!resolvedId) {
      setConditionMsg({
        type: 'error',
        text: 'No linked eBay Listing ID found on this item (or in notes/invoice ref). Use Pull Live eBay Listing below to enter one manually.'
      });
      return;
    }

    const reqId = ++conditionReqIdRef.current;
    setGeneratingReport(true);
    try {
      const data = await fetchEbayItemSnapshot(resolvedId);
      if (reqId !== conditionReqIdRef.current) return;

      let conditionText = data.condition || 'Unknown Condition';
      if (data.conditionDescription) {
        conditionText += ` - ${data.conditionDescription}`;
      }

      if (data.condition) setConditionHeader(data.condition);
      if (data.conditionDescription) setConditionSubheader(data.conditionDescription);
      if (data.categoryId) setEbayCategoryId(String(data.categoryId));
      if (data.categoryPath) setEbayCategoryPath(String(data.categoryPath));

      const reportLines = [];
      reportLines.push(`**Condition Report - ${new Date().toLocaleDateString()}**`);
      reportLines.push('');
      reportLines.push(`Based on our inspection and the listing details (Item ID: ${data.legacyItemId || resolvedId}), this item is described as:`);
      reportLines.push(`• ${conditionText}`);
      reportLines.push('');

      if (item.authenticator && item.authenticator !== 'Other') {
        reportLines.push(`**Authentication Guarantee:**`);
        reportLines.push(`This item has been authenticated by ${item.authenticator}. Certificate Number: ${item.cert_number || 'Available upon request'}.`);
        reportLines.push(`The authenticator's opinion is final and binding regarding the authenticity of the signature(s).`);
        reportLines.push('');
      }

      reportLines.push(`*Please review all provided high-resolution images carefully, as they constitute a major part of the condition report. If you have specific questions about corners, edges, or surfaces, please message us prior to purchase.*`);

      setDescription((prev) => (prev ? `${prev}\n\n${reportLines.join('\n')}` : reportLines.join('\n')));

      const conditionSourceLabel = data.source === 'inventory'
        ? 'Inventory API'
        : 'Browse API';
      setConditionMsg({
        type: 'success',
        text: `Condition report generated from eBay item ${data.legacyItemId || resolvedId} (${conditionSourceLabel}).`
      });
    } catch (err) {
      if (reqId !== conditionReqIdRef.current) return;
      setConditionMsg({
        type: 'error',
        text: `Failed to fetch eBay item details: ${err.message}`
      });
    } finally {
      if (reqId === conditionReqIdRef.current) {
        setGeneratingReport(false);
      }
    }
  };

  // Apply selectively checked fields from a live/ended eBay snapshot without clobbering untouched edits
  const handleApplyLiveSnapshot = (snapshot, selectedFields = {}) => {
    if (!snapshot) return;
    if (selectedFields.title && snapshot.title) {
      setTitle(String(snapshot.title).trim());
      setCustomEbayTitle(String(snapshot.title).trim().slice(0, 80));
    }
    if (selectedFields.price && snapshot.price != null && Number(snapshot.price) > 0) {
      const roundedPrice = roundTargetNet(snapshot.price);
      setTargetNet(roundedPrice !== '' ? String(roundedPrice) : '');
    }
    if (selectedFields.condition) {
      if (snapshot.condition) setConditionHeader(String(snapshot.condition));
      if (snapshot.conditionDescription) {
        const cleanDesc = stripInternalTrackingNotes(snapshot.conditionDescription);
        setConditionSubheader(cleanDesc);
      }
    }
    if (selectedFields.category && snapshot.categoryId) {
      setEbayCategoryId(String(snapshot.categoryId));
      if (snapshot.categoryPath) setEbayCategoryPath(String(snapshot.categoryPath));
    }
    if (selectedFields.aspects && Array.isArray(snapshot.localizedAspects) && snapshot.localizedAspects.length > 0) {
      setSpecs(prev => mergeAspectsIntoSpecs(prev, snapshot.localizedAspects));
    }
    if (selectedFields.images && (snapshot.image_url || (Array.isArray(snapshot.images) && snapshot.images.length > 0))) {
      if (snapshot.image_url) setPulledImageUrl(snapshot.image_url);
      if (Array.isArray(snapshot.images) && snapshot.images.length > 0) setPulledImages(snapshot.images);
    }
  };

  const handleUpsertSpec = (specKey, specVal) => {
    setSpecs(prev => upsertSpecLine(prev, specKey, specVal));
  };

  const handleApplyPhotoExtraction = (extracted, overwrite = false, applyOpts = {}) => {
    if (!extracted) return;
    const currentSnapshot = {
      item_name: title,
      item_type: itemType,
      category: productType,
      brand,
      item_condition: condition,
      condition_header: conditionHeader,
      condition_subheader: conditionSubheader,
      athlete_person: athlete,
      team_or_band: teamOrBand,
      sport_genre: sportOrGenre,
      authenticator,
      cert_number: certNumber,
      cert_verified: Boolean(item?.cert_verified),
      inscription,
      size,
      is_wearable: isWearable,
      is_custom_jersey: isCustomJersey,
      is_pickguard_guitar: isPickguardSignedGuitar,
      features,
      specs,
      compatibility,
      included_in_sale: includedInSale,
      image_url: pulledImageUrl,
      image_urls: pulledImages,
      ...(extractedExtraRef.current || {})
    };
    const { patch } = applyExtractionToForm(currentSnapshot, extracted, {
      overwrite,
      mergeAspectsIntoSpecs,
      ...(applyOpts && typeof applyOpts === 'object' ? applyOpts : {})
    });

    if (patch.item_type) handleChangeItemType(patch.item_type);
    if (patch.item_name) {
      setTitle(patch.item_name);
      if (overwrite || !customEbayTitle.trim()) {
        setCustomEbayTitle(String(patch.item_name).slice(0, 80));
      }
    }
    if (patch.brand !== undefined) setBrand(patch.brand);
    if (patch.category !== undefined) setProductType(patch.category);
    if (patch.item_condition !== undefined) setCondition(patch.item_condition);
    if (patch.condition_header !== undefined) setConditionHeader(patch.condition_header);
    if (patch.condition_subheader !== undefined) setConditionSubheader(patch.condition_subheader);
    if (patch.athlete_person !== undefined) setAthlete(patch.athlete_person);
    if (patch.team_or_band !== undefined) setTeamOrBand(patch.team_or_band);
    if (patch.sport_genre !== undefined) setSportOrGenre(patch.sport_genre);
    if (patch.authenticator !== undefined) setAuthenticator(patch.authenticator);
    if (patch.cert_number !== undefined) setCertNumber(patch.cert_number);
    if (patch.inscription !== undefined) setInscription(patch.inscription);
    if (patch.size !== undefined) setSize(patch.size);
    if (patch.is_wearable !== undefined) setIsWearable(Boolean(patch.is_wearable));
    if (patch.is_custom_jersey !== undefined) setIsCustomJersey(Boolean(patch.is_custom_jersey));
    if (patch.is_pickguard_guitar !== undefined) setIsPickguardSignedGuitar(Boolean(patch.is_pickguard_guitar));
    if (patch.features !== undefined) setFeatures(patch.features);
    if (patch.specs !== undefined) setSpecs(patch.specs);
    if (patch.compatibility !== undefined) setCompatibility(patch.compatibility);
    if (patch.included_in_sale !== undefined) setIncludedInSale(patch.included_in_sale);
    if (extracted.description && (overwrite || !String(description || '').trim())) {
      setDescription(extracted.description);
    }
    if (patch.image_url) setPulledImageUrl(patch.image_url);
    if (Array.isArray(patch.image_urls) && patch.image_urls.length > 0) {
      setPulledImages(patch.image_urls);
    }

    // Preserve extra extracted attributes (color, dimensions, upc, ink_color, signature_location, etc.) for save sync
    const extraKeys = [
      'color', 'colorway', 'dimensions', 'upc', 'item_subtype', 'auth_type', 'cert_verification_url',
      'ink_color', 'signature_location', 'signed_surface', 'jersey_style', 'jersey_number',
      'equipment_model', 'framing_status', 'frame_dimensions', 'photo_finish', 'guitar_type',
      'instrument_finish', 'media_format', 'album_title', 'case_included', 'media_included',
      'card_year', 'card_set', 'card_number', 'parallel_serial', 'card_grade', 'auto_grade',
      'source_vendor', 'source_lot_ref', 'best_listing_window'
    ];
    const nextExtra = { ...(extractedExtraRef.current || {}) };
    for (const k of extraKeys) {
      if (patch[k] !== undefined) nextExtra[k] = patch[k];
    }
    extractedExtraRef.current = nextExtra;
  };

  const handleUpsertChannelStatus = async ({ platformKey, platformName, externalListingId, listingUrl, status, metaPatch }) => {
    if (!item?.id) return;
    const res = await upsertItemPlatformListing(item.id, {
      platform_name: platformName,
      external_listing_id: externalListingId,
      listing_url: listingUrl,
      status
    });
    const nextListings = Array.isArray(res?.listings) ? res.listings : [];
    setPlatformListings(nextListings);
    const nextMeta = {
      ...(channelMeta || {}),
      [platformKey]: {
        ...(channelMeta?.[platformKey] || {}),
        ...(metaPatch || {})
      }
    };
    setChannelMeta(nextMeta);
    try {
      let existingAttrs = {};
      if (item.attributes) {
        existingAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      }
      await updateItem(item.id, {
        attributes: { ...existingAttrs, channel_meta: nextMeta }
      });
      if (onItemUpdated) {
        onItemUpdated({
          ...item,
          other_platform_listing_ids: JSON.stringify(nextListings),
          attributes: { ...existingAttrs, channel_meta: nextMeta }
        });
      }
    } catch (_) {
      // Primary platform_listings upsert already succeeded; ignore secondary attr sync errors
    }
  };

  const handleDeleteChannelStatus = async ({ platformKey, platformName }) => {
    if (!item?.id) return;
    const res = await deleteItemPlatformListing(item.id, platformName);
    const nextListings = Array.isArray(res?.listings) ? res.listings : [];
    setPlatformListings(nextListings);
    const nextMeta = { ...(channelMeta || {}) };
    delete nextMeta[platformKey];
    setChannelMeta(nextMeta);
    try {
      let existingAttrs = {};
      if (item.attributes) {
        existingAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      }
      await updateItem(item.id, {
        attributes: { ...existingAttrs, channel_meta: Object.keys(nextMeta).length > 0 ? nextMeta : null }
      });
      if (onItemUpdated) {
        onItemUpdated({
          ...item,
          other_platform_listing_ids: JSON.stringify(nextListings),
          attributes: { ...existingAttrs, channel_meta: Object.keys(nextMeta).length > 0 ? nextMeta : null }
        });
      }
    } catch (_) {}
  };

  const buildRichAiItemPayload = () => {
    let parsedAttrs = {};
    if (item?.attributes) {
      try {
        parsedAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      } catch (_) {}
    }
    const cleanNotes = stripInternalTrackingNotes(description || item?.notes || '');
    return {
      title: title || item?.item_name || '',
      brand: brand || '',
      model: item?.model || parsedAttrs.model || '',
      productType: productType || '',
      itemSubtype: item?.item_subtype || '',
      itemType: itemType || item?.item_type || '',
      color: parsedAttrs.color || parsedAttrs.colorway || '',
      condition: condition || '',
      conditionHeader: conditionHeader || '',
      conditionSubheader: conditionSubheader || '',
      authType: item?.auth_type || '',
      authenticator: authenticator || item?.authenticator || '',
      certNumber: certNumber || item?.cert_number || '',
      athletePerson: athlete || item?.athlete_person || '',
      teamOrBand: teamOrBand || parsedAttrs.team_or_band || '',
      inscription: inscription || parsedAttrs.inscription || '',
      size: size || parsedAttrs.size || '',
      jerseyStyle: parsedAttrs.jersey_style || '',
      jerseyNumber: parsedAttrs.jersey_number || '',
      equipmentModel: parsedAttrs.equipment_model || '',
      guitarType: parsedAttrs.guitar_type || '',
      instrumentFinish: parsedAttrs.instrument_finish || '',
      mediaFormat: parsedAttrs.media_format || '',
      albumTitle: parsedAttrs.album_title || '',
      photoFinish: parsedAttrs.photo_finish || '',
      cardYear: parsedAttrs.card_year || '',
      cardSet: parsedAttrs.card_set || '',
      cardNumber: parsedAttrs.card_number || '',
      parallelSerial: parsedAttrs.parallel_serial || '',
      cardGrade: parsedAttrs.card_grade || '',
      autoGrade: parsedAttrs.auto_grade || '',
      signedSurface: parsedAttrs.signed_surface || '',
      signatureLocation: parsedAttrs.signature_location || '',
      caseIncluded: Boolean(parsedAttrs.case_included),
      includedInSale: includedInSale || parsedAttrs.included_in_sale || '',
      upc: parsedAttrs.upc || '',
      ean: parsedAttrs.ean || '',
      framingStatus: item?.framing_status || '',
      frameDimensions: parsedAttrs.frame_dimensions || '',
      inkColor: parsedAttrs.ink_color || '',
      dimensions: parsedAttrs.dimensions || '',
      bundleItems: Array.isArray(item?.bundle_children) ? item.bundle_children : [],
      notes: cleanNotes,
      specs: specs || '',
      features: features || ''
    };
  };

  // Open unified AI control preselected to a scope (never runs AI automatically)
  const handleOpenAiWithScope = (scopeId) => {
    const safeScope = isValidAiScope(scopeId) ? scopeId : AI_SCOPE_IDS.DESCRIPTION_ONLY;
    setAiScope(safeScope);
    setAiPanelOpen(true);
    setAiError('');
    setAiAppliedNotice('');
    setAiPendingProposal(prev => (prev && prev.scope === safeScope ? prev : null));
    setAiPickedTitles(prev => (safeScope === AI_SCOPE_IDS.TITLE_SUGGESTIONS ? prev : {}));
  };

  const handleSelectAiScope = (scopeId) => {
    if (!isValidAiScope(scopeId)) return;
    setAiScope(scopeId);
    setAiError('');
    setAiPendingProposal(prev => (prev && prev.scope === scopeId ? prev : null));
    setAiPickedTitles({});
  };

  // Run scoped AI generation and present preview before apply (never mutates item directly)
  const handleRunScopedAi = async () => {
    if (!item) return;
    const targetScope = isValidAiScope(aiScope) ? aiScope : AI_SCOPE_IDS.DESCRIPTION_ONLY;
    const reqId = ++aiRequestIdRef.current;
    setAiRunning(true);
    setAiError('');
    setAiAppliedNotice('');
    setAiPickedTitles({});
    try {
      const rich = buildRichAiItemPayload();
      const res = await generateScopedAiListingApi({
        ...rich,
        scope: targetScope,
        platform,
        specs: parsedSpecs,
        athlete,
        teamOrBand,
        sportOrGenre,
        authenticator,
        certNumber,
        inscription,
        size,
        isWearable,
        isCustomJersey,
        isPickguardSignedGuitar,
        targetNet: (targetNet !== '' && targetNet != null && roundTargetNet(targetNet) !== '') ? roundTargetNet(targetNet) : null,
        min_sell_price: item.min_sell_price,
        suggested_list_price: item.suggested_list_price,
        current_list_price: item.current_list_price
      });
      if (reqId !== aiRequestIdRef.current) return;
      if (!res || res.success === false || !res.proposed) {
        throw new Error(res?.error || 'Failed to generate AI listing updates.');
      }

      const activeBaseline = generated[platform] || {};
      const activeCurrentTitle = platform === 'ebay'
        ? (customEbayTitle.trim() || activeBaseline.title || title || item.item_name || '')
        : (customChannelTitles[platform]?.trim() || activeBaseline.title || '');
      const currentDiffSnapshot = {
        condition_subheader: conditionSubheader,
        features,
        description,
        specs,
        compatibility,
        channel_title: activeCurrentTitle,
        relist_title: aiPlatformPayloads[platform]?.payload?.relist_title || activeBaseline.payload?.relist_title || activeBaseline.relistTitle || '',
        description_html: aiPlatformPayloads[platform]?.payload?.description_html || activeBaseline.htmlBody || '',
        description_plain_text: aiPlatformPayloads[platform]?.payload?.description_plain_text || activeBaseline.textBody || activeBaseline.notes || activeBaseline.description || '',
        hashtags: aiPlatformPayloads[platform]?.payload?.hashtags || activeBaseline.payload?.hashtags || [],
        product_tags: aiPlatformPayloads[platform]?.payload?.product_tags || activeBaseline.payload?.product_tags || []
      };

      const diffs = buildScopeDiffEntries(targetScope, currentDiffSnapshot, res.proposed, { platform });
      setAiPendingProposal({
        scope: targetScope,
        platform: res.platform || platform,
        allowed_fields: res.allowed_fields || [],
        proposed: {
          ...res.proposed,
          validation: res.validation,
          rules_version: res.rules_version
        },
        diffs,
        ignored_out_of_scope_fields: Array.isArray(res.ignored_out_of_scope_fields) ? res.ignored_out_of_scope_fields : [],
        clamped_fields: Array.isArray(res.clamped_fields) ? res.clamped_fields : [],
        title_token_diff: res.title_token_diff || null,
        semantic_warnings: Array.isArray(res.semantic_warnings) ? res.semantic_warnings : [],
        specs_notices: Array.isArray(res.specs_notices) ? res.specs_notices : [],
        model_output_hash: res.model_output_hash || ''
      });
    } catch (err) {
      if (reqId !== aiRequestIdRef.current) return;
      setAiError(err?.message || 'Failed to generate AI listing updates.');
    } finally {
      if (reqId === aiRequestIdRef.current) {
        setAiRunning(false);
      }
    }
  };

  // Apply previewed AI proposal strictly within its scope (never saves to D1 or pushes to eBay)
  const handleApplyAiProposal = () => {
    if (!aiPendingProposal) return;
    const { scope: propScope, platform: propPlatform, proposed: propData } = aiPendingProposal;
    const currentState = {
      conditionSubheader,
      features,
      description,
      specs,
      compatibility,
      aiGeneratedMiddleSection,
      aiPlatformPayloads,
      customEbayTitle,
      customChannelTitles
    };
    const nextState = applyScopedProposalToState(propScope, currentState, propData, { platform: propPlatform || platform });

    if (nextState.conditionSubheader !== conditionSubheader) setConditionSubheader(nextState.conditionSubheader);
    if (nextState.features !== features) setFeatures(nextState.features);
    if (nextState.description !== description) setDescription(nextState.description);
    if (nextState.specs !== specs) setSpecs(nextState.specs);
    if (nextState.compatibility !== compatibility) setCompatibility(nextState.compatibility);
    if (nextState.aiGeneratedMiddleSection !== aiGeneratedMiddleSection) setAiGeneratedMiddleSection(nextState.aiGeneratedMiddleSection);
    if (nextState.aiPlatformPayloads !== aiPlatformPayloads) setAiPlatformPayloads(nextState.aiPlatformPayloads);
    if (nextState.customEbayTitle !== customEbayTitle) setCustomEbayTitle(nextState.customEbayTitle);
    if (nextState.customChannelTitles !== customChannelTitles) setCustomChannelTitles(nextState.customChannelTitles);

    setAiPendingProposal(null);
    setAiError('');
    setAiAppliedNotice(`Applied AI ${AI_SCOPES[propScope]?.label || propScope} changes to workspace draft. Click Save Item to persist.`);
  };

  // Discard previewed AI output without modifying workspace state
  const handleDiscardAiProposal = () => {
    setAiPendingProposal(null);
    setAiPickedTitles({});
    setAiError('');
  };

  // Pick a single channel title suggestion (never auto-applied, never affects other channels)
  const handlePickChannelTitle = (channel, chosenTitle) => {
    const nextState = applyChannelTitlePick(
      { customEbayTitle, customChannelTitles },
      channel,
      chosenTitle
    );
    if (nextState.customEbayTitle !== customEbayTitle) setCustomEbayTitle(nextState.customEbayTitle);
    if (nextState.customChannelTitles !== customChannelTitles) setCustomChannelTitles(nextState.customChannelTitles);
    setAiPickedTitles(prev => ({ ...prev, [channel]: chosenTitle }));
  };

  const handleResetCustomChannelTitle = (channel) => {
    setCustomChannelTitles(prev => ({ ...prev, [channel]: '' }));
    setAiPickedTitles(prev => {
      if (!prev[channel]) return prev;
      const copy = { ...prev };
      delete copy[channel];
      return copy;
    });
  };

  const handleResetPlatformAi = (targetPlatform = platform) => {
    setAiPlatformPayloads(prev => {
      const next = { ...prev };
      delete next[targetPlatform];
      return next;
    });
    setPlatformAiMsg({
      type: 'info',
      text: `Reverted ${getPlatformRules(targetPlatform).name} to live rule-engine defaults.`
    });
  };

  // Parse Key-Value text blocks
  const parsedSpecs = useMemo(() => {
    if (!specs.trim()) return [];
    return specs.split('\n').map(line => {
      const idx = line.indexOf(':');
      if (idx === -1) return null;
      return { label: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
    }).filter(Boolean);
  }, [specs]);

  const parsedCompatibility = useMemo(() => {
    if (!compatibility.trim()) return [];
    return compatibility.split('\n').map(line => {
      const idx = line.indexOf(':');
      if (idx === -1) return null;
      return { label: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
    }).filter(Boolean);
  }, [compatibility]);

  const handleChangeItemType = (nextType) => {
    setItemType(nextType);
    if (nextType === ITEM_TYPES.AUTOGRAPHED_APPAREL) {
      setIsWearable(true);
      setIsPickguardSignedGuitar(false);
    } else if (nextType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR) {
      setIsWearable(true);
      setIsCustomJersey(false);
      setIsPickguardSignedGuitar(false);
    } else if (nextType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT) {
      setIsWearable(false);
      setIsCustomJersey(false);
    } else {
      setIsWearable(false);
      setIsCustomJersey(false);
      setIsPickguardSignedGuitar(false);
    }
  };

  // Shared generation options memo (reused by platform generators and EbayTitleBuilder)
  const generationOptions = useMemo(() => {
    if (!item) return {};
    return {
      enforcePlatformRules: true,
      itemType: itemType || item.item_type,
      title: title || item.item_name,
      brand,
      productType,
      model: item.model || undefined,
      conditionHeader,
      conditionSubheader,
      condition,
      features,
      specs: parsedSpecs,
      compatibility: parsedCompatibility,
      description,
      includedInSale,
      shippingPolicy,
      returnPolicy,
      aiGeneratedMiddleSection,
      athlete,
      teamOrBand,
      sportOrGenre,
      authenticator,
      certNumber,
      inscription,
      size,
      isWearable,
      isCustomJersey,
      isPickguardSignedGuitar,
      targetNet: (targetNet !== '' && targetNet != null && roundTargetNet(targetNet) !== '') ? roundTargetNet(targetNet) : undefined,
      deliveryMode: fbDeliveryMode,
      pickupLocation: fbPickupArea,
      localPrice: fbCustomLocalPrice !== '' && Number(fbCustomLocalPrice) > 0 ? Number(fbCustomLocalPrice) : undefined
    };
  }, [
    item, itemType, title, brand, productType, conditionHeader, conditionSubheader,
    condition, features, parsedSpecs, parsedCompatibility, description, includedInSale,
    shippingPolicy, returnPolicy, aiGeneratedMiddleSection, athlete, teamOrBand,
    sportOrGenre, authenticator, certNumber, inscription, size, isWearable,
    isCustomJersey, isPickguardSignedGuitar, targetNet,
    fbDeliveryMode, fbPickupArea, fbCustomLocalPrice
  ]);

  // Generate All Platform Copy
  const generated = useMemo(() => {
    if (!item) return {};
    const ebay = generateEbayCopy(item, generationOptions);
    const facebook = generateFacebookCopy(item, generationOptions);
    const whatnot = generateWhatnotCopy(item, generationOptions);
    const mercari = generateMercariCopy(item, generationOptions);
    const reverb = generateReverbCopy(item, generationOptions);

    return { ebay, facebook, whatnot, mercari, reverb };
  }, [item, generationOptions]);

  // Category condition policy options. This hook must stay above every early return so the
  // hook count is identical whether isOpen is false or true (React error #310 guard).
  const policyOptions = useMemo(
    () => buildConditionPolicyOptions(categoryConditions),
    [categoryConditions]
  );

  // Phase 3b condition descriptor hooks. Every hook below must stay above the early return so
  // the hook count is identical whether isOpen is false or true (React error #310 guard).
  const matchedPolicyOption = useMemo(
    () => (policyOptions.length > 0 ? matchConditionOption(categoryConditions, condition) : null),
    [policyOptions, categoryConditions, condition]
  );
  const matchedConditionDescriptorId = matchedPolicyOption ? String(matchedPolicyOption.condition_id || '') : '';
  const conditionDescriptorDefs = useMemo(
    () => (matchedPolicyOption && Array.isArray(matchedPolicyOption.condition_descriptors)
      ? matchedPolicyOption.condition_descriptors
      : []),
    [matchedPolicyOption]
  );

  useEffect(() => {
    if (!matchedConditionDescriptorId) return;
    const previousId = lastDescriptorConditionIdRef.current;
    if (previousId && previousId !== matchedConditionDescriptorId) {
      setConditionDescriptorValues({});
      setConditionDescriptorInfo({});
      descriptorTouchedRef.current = new Set();
    }
    lastDescriptorConditionIdRef.current = matchedConditionDescriptorId;
  }, [matchedConditionDescriptorId]);

  // Graded (2750) auto-prefill from existing Outpost attributes. Ungraded (4000) Card Condition is
  // never prefilled because Outpost labels are not an eBay card condition claim.
  useEffect(() => {
    if (matchedConditionDescriptorId !== '2750' || conditionDescriptorDefs.length === 0) return;
    const cleanAuthenticator = String(authenticator || '').trim();
    const cleanCert = String(certNumber || '').trim();
    const cleanGrade = String(cardGrade || '').trim();
    const gradeTokens = cleanGrade.split(/\s+/).filter(Boolean);
    const leadingGraderToken = gradeTokens.length > 1 && /^[A-Za-z]{2,10}$/.test(gradeTokens[0]) ? gradeTokens[0] : '';
    const strippedGrade = leadingGraderToken ? gradeTokens.slice(1).join(' ') : cleanGrade;
    const fillValues = {};
    const fillInfo = {};
    for (const descriptor of conditionDescriptorDefs) {
      const id = String(descriptor?.condition_descriptor_id || '').trim();
      if (!id || descriptorTouchedRef.current.has(id)) continue;
      const name = String(descriptor?.condition_descriptor_name || '').toLowerCase();
      const values = Array.isArray(descriptor?.values) ? descriptor.values : [];
      const isFreeText = descriptor?.mode === 'FREE_TEXT' || values.length === 0;
      if (isFreeText) {
        if (name.includes('cert') && cleanCert && !String(conditionDescriptorInfo[id] || '').trim()) {
          fillInfo[id] = cleanCert.slice(0, descriptor?.max_length || 64);
        }
        continue;
      }
      const existingValue = conditionDescriptorValues[id];
      const hasExistingValue = Array.isArray(existingValue)
        ? existingValue.some(v => String(v || '').trim())
        : Boolean(String(existingValue == null ? '' : existingValue).trim());
      if (hasExistingValue) continue;
      if (name.includes('grader')) {
        const match = matchDescriptorValueId(values, [leadingGraderToken, cleanAuthenticator].filter(Boolean));
        if (match) fillValues[id] = match;
      } else if (name.includes('grade') && !name.includes('auto')) {
        const match = matchDescriptorValueId(values, [strippedGrade].filter(Boolean));
        if (match) fillValues[id] = match;
      } else if (name.includes('cert')) {
        const match = matchDescriptorValueId(values, [cleanCert].filter(Boolean));
        if (match) fillValues[id] = match;
      }
    }
    if (Object.keys(fillValues).length > 0) {
      setConditionDescriptorValues(prev => {
        const next = { ...(prev || {}) };
        let changed = false;
        for (const [id, value] of Object.entries(fillValues)) {
          const current = next[id];
          const isEmpty = Array.isArray(current)
            ? current.every(v => !String(v || '').trim())
            : !String(current == null ? '' : current).trim();
          if (isEmpty) {
            next[id] = value;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (Object.keys(fillInfo).length > 0) {
      setConditionDescriptorInfo(prev => {
        const next = { ...(prev || {}) };
        let changed = false;
        for (const [id, value] of Object.entries(fillInfo)) {
          if (!String(next[id] == null ? '' : next[id]).trim()) {
            next[id] = value;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [matchedConditionDescriptorId, conditionDescriptorDefs, authenticator, certNumber, cardGrade]);

  const conditionDescriptorPayload = useMemo(() => {
    if (!matchedConditionDescriptorId || conditionDescriptorDefs.length === 0) return null;
    const values = {};
    const additionalInfo = {};
    for (const descriptor of conditionDescriptorDefs) {
      const id = String(descriptor?.condition_descriptor_id || '').trim();
      if (!id) continue;
      const isFreeText = descriptor?.mode === 'FREE_TEXT'
        || !(Array.isArray(descriptor?.values) && descriptor.values.length > 0);
      if (isFreeText) {
        const text = String(conditionDescriptorInfo[id] == null ? '' : conditionDescriptorInfo[id]).trim();
        if (text) additionalInfo[id] = text.slice(0, 200);
        continue;
      }
      const rawValue = conditionDescriptorValues[id];
      if (Array.isArray(rawValue)) {
        const list = rawValue.map(v => String(v == null ? '' : v).trim()).filter(Boolean).slice(0, 5);
        if (list.length > 0) values[id] = list;
      } else {
        const text = String(rawValue == null ? '' : rawValue).trim();
        if (text) values[id] = text;
      }
    }
    return { condition_id: matchedConditionDescriptorId, values, additional_info: additionalInfo };
  }, [matchedConditionDescriptorId, conditionDescriptorDefs, conditionDescriptorValues, conditionDescriptorInfo]);

  const currentDirtyKey = useMemo(() => buildWorkspaceDirtySnapshot({
    title,
    brand,
    productType,
    condition,
    conditionHeader,
    conditionSubheader,
    features,
    specs,
    compatibility,
    description,
    includedInSale,
    aiGeneratedMiddleSection,
    customEbayTitle,
    customChannelTitles,
    aiPlatformPayloads
  }), [
    title, brand, productType, condition, conditionHeader, conditionSubheader,
    features, specs, compatibility, description, includedInSale,
    aiGeneratedMiddleSection, customEbayTitle, customChannelTitles, aiPlatformPayloads
  ]);
  const isWorkspaceDirty = Boolean(workspaceBaselineKey && currentDirtyKey !== workspaceBaselineKey);
  latestEbayHtmlRef.current = aiPlatformPayloads?.ebay?.payload?.description_html || generated?.ebay?.htmlBody || '';

  const copyToClipboard = (text, fieldName, noticeText = '') => {
    navigator.clipboard.writeText(text);
    setCopiedField(fieldName);
    if (noticeText) {
      setFbCopyNotice(noticeText);
    }
    setTimeout(() => {
      setCopiedField('');
    }, 2000);
  };

  if (!isOpen || !item) return null;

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
  const curEbay = customEbayTitle.trim()
    ? { ...baseEbay, title: customEbayTitle.trim() }
    : baseEbay;
  const baseFacebook = mergeAiOverride('facebook', generated.facebook);
  const curFacebook = customChannelTitles.facebook?.trim()
    ? { ...baseFacebook, title: customChannelTitles.facebook.trim() }
    : baseFacebook;
  const baseWhatnot = mergeAiOverride('whatnot', generated.whatnot);
  const curWhatnot = customChannelTitles.whatnot?.trim()
    ? { ...baseWhatnot, title: customChannelTitles.whatnot.trim() }
    : baseWhatnot;
  const baseMercari = mergeAiOverride('mercari', generated.mercari);
  const curMercari = customChannelTitles.mercari?.trim()
    ? { ...baseMercari, title: customChannelTitles.mercari.trim() }
    : baseMercari;
  const baseReverb = mergeAiOverride('reverb', generated.reverb);
  const curReverb = customChannelTitles.reverb?.trim()
    ? { ...baseReverb, title: customChannelTitles.reverb.trim() }
    : baseReverb;
  const platformMap = {
    ebay: curEbay,
    facebook: curFacebook,
    mercari: curMercari,
    whatnot: curWhatnot,
    reverb: curReverb
  };
  const activePlatformData = platformMap[platform] || curEbay;
  const activePlatformRules = getPlatformRules(platform);
  const activePayload = activePlatformData.payload || {};
  const activeValidation = activePlatformData.validation || { passed: true, checks: [], errors: [], warnings: [] };
  const activeTitleUtf16 = computeUtf16Length(activePlatformData.title || '');

  const hasPolicyOptions = policyOptions.length > 0;
  const matchedConditionOption = hasPolicyOptions
    ? matchConditionOption(categoryConditions, condition)
    : null;
  const currentInventoryCondition = matchedConditionOption
    ? matchedConditionOption.inventory_condition
    : resolveInventoryConditionEnum(null, condition);
  const currentConditionId = matchedConditionOption && /^\d+$/.test(String(matchedConditionOption.condition_id || ''))
    ? String(matchedConditionOption.condition_id)
    : null;
  const isConditionAllowed = !hasPolicyOptions || categoryConditions?.fallback === true || Boolean(matchedConditionOption);
  const conditionRequiresDescriptors = hasPolicyOptions && (
    Boolean(matchedConditionOption?.requires_descriptors) || categoryConditions?.requires_descriptors === true
  );
  const allowedPolicyLabels = policyOptions.map(o => o.label);
  const suggestedPolicyLabel = hasPolicyOptions
    ? pickAllowedConditionLabel(categoryConditions, condition)
    : '';

  const missingDescriptorDefs = conditionDescriptorDefs
    .filter(descriptor => descriptor.required === true)
    .filter(descriptor => {
      const id = String(descriptor.condition_descriptor_id || '').trim();
      const isFreeText = descriptor.mode === 'FREE_TEXT'
        || !(Array.isArray(descriptor.values) && descriptor.values.length > 0);
      if (isFreeText) return !String(conditionDescriptorInfo[id] == null ? '' : conditionDescriptorInfo[id]).trim();
      const rawValue = conditionDescriptorValues[id];
      return Array.isArray(rawValue)
        ? !rawValue.some(v => String(v || '').trim())
        : !String(rawValue == null ? '' : rawValue).trim();
    });
  const missingDescriptorNames = missingDescriptorDefs.map(descriptor => descriptor.condition_descriptor_name || descriptor.condition_descriptor_id);
  const missingAspectNames = findMissingRequiredAspects(aspectDefs, aspectValues);
  const requiredDescriptorIds = conditionDescriptorDefs
    .filter(descriptor => descriptor.required === true)
    .map(descriptor => String(descriptor.condition_descriptor_id || '').trim())
    .filter(Boolean);

  const handleDescriptorValueChange = (descriptorId, nextValue) => {
    const id = String(descriptorId || '').trim();
    if (!id) return;
    descriptorTouchedRef.current.add(id);
    setConditionDescriptorValues(prev => ({ ...(prev || {}), [id]: nextValue }));
  };

  const handleDescriptorInfoChange = (descriptorId, nextText) => {
    const id = String(descriptorId || '').trim();
    if (!id) return;
    descriptorTouchedRef.current.add(id);
    setConditionDescriptorInfo(prev => ({ ...(prev || {}), [id]: nextText }));
  };

  const handleApplyPolicyCondition = (label) => {
    if (!label) return;
    setCondition(label);
    setConditionPolicyMessage(`Condition set to ${label} for this eBay category.`);
  };

  const executePublishToEbay = async ({ forceNew = false, confirmDuplicateListingId = '' } = {}) => {
    setPublishingEbay(true);
    setPublishResult(null);

    try {
      const middleSection = aiGeneratedMiddleSection;

      const res = await createEbayListingApi({
        item_id: item.id,
        title: curEbay.title || title || item.item_name,
        description_html: curEbay.htmlBody,
        price: item.current_list_price || item.suggested_list_price || item.min_sell_price,
        category_id: ebayCategoryId?.trim() || undefined,
        condition: condition || undefined,
        condition_id: currentConditionId,
        condition_enum: currentInventoryCondition,
        condition_description: (conditionSubheader || conditionHeader || '').trim() || undefined,
        condition_policy_allowed: hasPolicyOptions ? categoryConditions.allowed_inventory_conditions : undefined,
        condition_descriptors: conditionDescriptorPayload,
        condition_descriptor_required_ids: requiredDescriptorIds,
        aspects: aspectDefs.length > 0 ? sanitizeAspectValues(aspectDefs, aspectValues) : undefined,
        required_aspects: aspectDefs.filter(def => def.required).map(def => def.name),
        use_ai: Boolean(middleSection),
        shipping_cost: item.buyer_shipping_cost || 0,
        free_shipping: item.buyer_shipping_cost === 0,
        ...(forceNew ? { force_new: true, confirm_duplicate_listing_id: confirmDuplicateListingId } : {})
      });

      if (res?.success) {
        setPublishResult({
          success: true,
          action: res.action || 'created',
          listing_id: res.listing_id,
          ebay_url: res.ebay_url,
          warning: res.warning
        });
        if (onListingCreated) {
          onListingCreated(res.item || { ...item, ebay_listing_id: res.listing_id, status: 'Listed' });
        }
      } else {
        setPublishResult({
          success: false,
          error: res?.error || 'Failed to publish listing to eBay',
          errorLines: formatEbayPublishError(res)
        });
      }
    } catch (err) {
      const errorLines = formatEbayPublishError(err, 'Error communicating with eBay API');
      setPublishResult({
        success: false,
        error: errorLines.join('\n'),
        errorLines
      });
    } finally {
      setPublishingEbay(false);
    }
  };

  const publishAction = getEbayPublishAction(item);
  const canSaveAndPush = isSaveAndPushEligible(item, true);

  const resolveCombinedPushAspects = (targetItem = item) => {
    let targetAttrs = {};
    if (targetItem?.attributes) {
      try {
        targetAttrs = typeof targetItem.attributes === 'string'
          ? JSON.parse(targetItem.attributes)
          : targetItem.attributes;
      } catch (_) {}
    }
    const storedAspects = resolveOutpostComparableAspects(targetItem, targetAttrs);
    const formAspects = aspectDefs.length > 0 ? sanitizeAspectValues(aspectDefs, aspectValues) : {};
    const combined = buildPushAspectsPatch(storedAspects, formAspects, aspectTouchedRef.current);
    return Object.keys(combined).length > 0 ? combined : undefined;
  };

  const handleSaveAndPushToEbay = async () => {
    if (!canSaveAndPush || savingItem || savingAndPushing || publishingEbay) return;
    setSavingAndPushing(true);
    try {
      const sanitizedHtml = sanitizeListingHtml(curEbay.htmlBody || '');
      const nextTitle = curEbay.title || title || item.item_name;
      await executeSaveAndPushHandoff({
        saveItem: () => {
          pendingSaveHtmlRef.current = sanitizedHtml;
          return handleSaveItem();
        },
        buildPushPatch: (savedItem) => {
          const aspectsObj = resolveCombinedPushAspects(savedItem || item);
          const nextCondDesc = String(conditionSubheader || '').trim();
          return {
            title: nextTitle,
            description: sanitizedHtml,
            ...(nextCondDesc ? { condition_description: nextCondDesc } : {}),
            ...(aspectsObj ? { aspects: aspectsObj } : {})
          };
        },
        onOpenPushPreview: (savedItem, patch) => {
          setPushDiffItem(savedItem);
          setPushDiffPatch(patch);
          setPushDiffOpen(true);
        },
        onSaveError: (msg) => setSaveError(msg)
      });
    } finally {
      setSavingAndPushing(false);
    }
  };

  const handlePublishToEbay = async () => {
    if (!item?.id) return;
    if (hasPolicyOptions && !isConditionAllowed) {
      setPublishResult({
        success: false,
        error: `Condition "${condition}" is not allowed for eBay category ${ebayCategoryId}. Allowed: ${allowedPolicyLabels.join(', ')}.`
      });
      return;
    }
    if (conditionDescriptorDefs.length > 0 && missingDescriptorNames.length > 0) {
      setPublishResult({
        success: false,
        error: `Missing required eBay condition details: ${missingDescriptorNames.join(', ')}. Fill them in under Condition Details before publishing.`,
        errorLines: [`Missing required eBay condition details: ${missingDescriptorNames.join(', ')}`]
      });
      return;
    }
    if (aspectDefs.length > 0 && missingAspectNames.length > 0) {
      setPublishResult({
        success: false,
        error: `Missing required eBay item specifics: ${missingAspectNames.join(', ')}. Fill them in under eBay Item Specifics before publishing.`,
        errorLines: [`Missing required eBay item specifics: ${missingAspectNames.join(', ')}`]
      });
      return;
    }

    // Ended listing with an existing ID -> require explicit duplicate/relist confirm naming old listing ID
    if (publishAction.mode === 'republish') {
      setRepublishConfirmOpen(true);
      return;
    }

    // Existing live listing -> route strictly through Push to eBay diff preview
    if (publishAction.mode === 'push') {
      if (isWorkspaceDirty || savingItem || savingAndPushing) {
        await handleSaveAndPushToEbay();
        return;
      }
      const aspectsObj = resolveCombinedPushAspects(item);
      const nextCondDesc = String(conditionSubheader || '').trim();
      setPushDiffPatch({
        title: curEbay.title || title || item.item_name,
        description: sanitizeListingHtml(curEbay.htmlBody || ''),
        ...(nextCondDesc ? { condition_description: nextCondDesc } : {}),
        ...(aspectsObj ? { aspects: aspectsObj } : {})
      });
      setPushDiffOpen(true);
      return;
    }

    await executePublishToEbay();
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-sm animate-fade-in overflow-y-auto">
      <div className="w-full max-w-4xl glass-card rounded-2xl border border-slate-700/80 shadow-2xl overflow-hidden my-auto animate-scale-up flex flex-col max-h-[92dvh]">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 px-3.5 py-3 sm:px-6 sm:py-4 border-b border-slate-800 bg-slate-900/80 shrink-0">
          <div className="flex items-center gap-2 sm:gap-2.5 flex-1 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 font-black flex-shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0">
              <h2 className="text-sm font-black text-slate-100 flex items-center gap-2 min-w-0">
                <span className="min-w-0 break-words line-clamp-2 sm:block sm:truncate">{LISTING_WORKSPACE_NAME}</span>
                {isWorkspaceDirty && !saveSuccess && (
                  <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0">
                    Unsaved changes
                  </span>
                )}
              </h2>
              <p className="text-[11px] text-slate-400 truncate sm:max-w-md">{title || item.item_name}</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
            <button
              type="button"
              onClick={onBackToItemDetails || onClose}
              className="px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700 hover:text-white"
              title="Return to Item Details"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Back to Item Details</span>
              <span className="md:hidden">Back</span>
            </button>
            <button
              type="button"
              onClick={() => setAiPanelOpen(prev => !prev)}
              aria-expanded={aiPanelOpen}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer whitespace-nowrap ${
                aiPanelOpen
                  ? 'bg-amber-400 text-slate-950 border-amber-300 shadow-md shadow-amber-500/20'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/40 hover:bg-amber-500/25'
              }`}
              title="Open scoped AI regeneration panel"
            >
              {aiRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">Regenerate with AI</span>
              <span className="sm:hidden">AI</span>
            </button>
            <button
              type="button"
              onClick={handleSaveItem}
              disabled={savingItem || savingAndPushing}
              className="px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/30 disabled:opacity-50"
              title="Save all changes to item in database"
            >
              {savingItem && !savingAndPushing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : saveSuccess ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Save className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{savingItem && !savingAndPushing ? 'Saving...' : saveSuccess ? 'Saved!' : 'Save Item'}</span>
              <span className="sm:hidden">{savingItem && !savingAndPushing ? '...' : saveSuccess ? 'Saved' : 'Save'}</span>
            </button>
            {canSaveAndPush && (
              <button
                type="button"
                onClick={handleSaveAndPushToEbay}
                disabled={savingItem || savingAndPushing || publishingEbay}
                className="px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer bg-amber-500 hover:bg-amber-400 text-slate-950 border-amber-400/60 shadow-md shadow-amber-500/20 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                title="Save changes and open Push to eBay diff preview"
              >
                {savingAndPushing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                <span className="hidden sm:inline">{savingAndPushing ? 'Saving...' : 'Save & Push to eBay'}</span>
                <span className="sm:hidden">{savingAndPushing ? '...' : 'Save & Push'}</span>
              </button>
            )}
            <button
              onClick={() => setShowEditor(!showEditor)}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer ${
                showEditor
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                  : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{showEditor ? 'Hide Details Form' : 'Edit Listing Details'}</span>
              <span className="sm:hidden">{showEditor ? 'Hide' : 'Details'}</span>
              {showEditor ? <ChevronUp className="w-3 h-3 ml-0.5" /> : <ChevronDown className="w-3 h-3 ml-0.5" />}
            </button>
            <button
              onClick={onClose}
              className="w-9 h-9 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
              aria-label="Close modal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Unsaved Draft Notice Banner */}
        {showUnsavedDraftBanner && !saveSuccess && (
          <div className="mx-4 mt-2 p-2.5 rounded-xl bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs flex items-center gap-2 shrink-0">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
            <span className="flex-1 font-medium">
              Loaded with unsaved edits from Item Detail - click Save Item to persist changes
            </span>
            <button
              type="button"
              onClick={() => setShowUnsavedDraftBanner(false)}
              className="text-amber-300/70 hover:text-white cursor-pointer"
              aria-label="Dismiss unsaved edits notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Global Save Feedback Banner */}
        {saveError && (
          <div className="mx-4 mt-2 p-2.5 rounded-xl bg-rose-950/70 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-2 shrink-0">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            <span className="flex-1 font-medium">{saveError}</span>
            <button type="button" onClick={() => setSaveError('')} className="text-slate-400 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        {saveSuccess && (
          <div className="mx-4 mt-2 p-2 rounded-xl bg-emerald-950/70 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2 shrink-0">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span className="flex-1 font-medium">Item details, guardrails, and specifications successfully saved to database!</span>
          </div>
        )}
        {aiAppliedNotice && (
          <div className="mx-4 mt-2 p-2 rounded-xl bg-emerald-950/60 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2 shrink-0">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span className="flex-1 font-medium">{aiAppliedNotice}</span>
            <button
              type="button"
              onClick={() => setAiAppliedNotice('')}
              className="text-emerald-300/80 hover:text-white cursor-pointer"
              aria-label="Dismiss AI applied notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Unified Scoped AI Panel (Single Regenerate with AI control) */}
        <WorkspaceAiPanel
          isOpen={aiPanelOpen}
          onClose={() => setAiPanelOpen(false)}
          selectedScope={aiScope}
          onSelectScope={handleSelectAiScope}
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
          onDiscardProposal={handleDiscardAiProposal}
          onPickChannelTitle={handlePickChannelTitle}
        />

        {/* Scrollable Container */}
        <div className="overflow-y-auto flex-1 p-3.5 sm:p-6 space-y-4 sm:space-y-6">
          {/* Collapsible Item Details / Amazon Lookup Form */}
          {showEditor && (
            <ListingDetailsForm
              itemId={item.id}
              itemType={itemType}
              onChangeItemType={handleChangeItemType}
              onApplyPhotoExtraction={handleApplyPhotoExtraction}
              itemCategory={item.category}
              isVinescout={Boolean(item.is_vinescout)}
              showAmazonAssist={showAmazonAssist}
              setShowAmazonAssist={setShowAmazonAssist}
              asinInput={asinInput}
              setAsinInput={setAsinInput}
              showSmartPaste={showSmartPaste}
              setShowSmartPaste={setShowSmartPaste}
              smartPasteText={smartPasteText}
              setSmartPasteText={setSmartPasteText}
              fetchingAmazon={fetchingAmazon}
              handleFetchAmazon={handleFetchAmazon}
              handleExtractFromSmartPaste={handleExtractFromSmartPaste}
              amazonMsg={amazonMsg}
              title={title}
              setTitle={setTitle}
              brand={brand}
              setBrand={setBrand}
              productType={productType}
              setProductType={setProductType}
              condition={condition}
              setCondition={setCondition}
              conditionHeader={conditionHeader}
              setConditionHeader={setConditionHeader}
              conditionSubheader={conditionSubheader}
              setConditionSubheader={setConditionSubheader}
              ebayCategoryId={ebayCategoryId}
              ebayCategoryPath={ebayCategoryPath}
              onChangeEbayCategory={handleChangeCategory}
              onSuggestCategory={handleSuggestCategory}
              categorySuggestions={categorySuggestions}
              loadingCategorySuggest={loadingCategorySuggest}
              aspectDefs={aspectDefs}
              aspectValues={aspectValues}
              onChangeAspect={handleChangeAspect}
              missingAspectNames={missingAspectNames}
              loadingAspects={aspectsLoading}
              aspectsError={aspectsError}
              categoryConditions={categoryConditions}
              loadingCategoryConditions={loadingCategoryConditions}
              conditionPolicyMessage={conditionPolicyMessage}
              onApplyPolicyCondition={handleApplyPolicyCondition}
              conditionDescriptorDefs={conditionDescriptorDefs}
              conditionDescriptorValues={conditionDescriptorValues}
              conditionDescriptorInfo={conditionDescriptorInfo}
              onDescriptorValueChange={handleDescriptorValueChange}
              onDescriptorInfoChange={handleDescriptorInfoChange}
              missingDescriptorNames={missingDescriptorNames}
              onOpenAiScope={handleOpenAiWithScope}
              generatingReport={generatingReport}
              handleAutoGenerateCondition={handleAutoGenerateCondition}
              conditionMsg={conditionMsg}
              features={features}
              setFeatures={setFeatures}
              specs={specs}
              setSpecs={setSpecs}
              compatibility={compatibility}
              setCompatibility={setCompatibility}
              athlete={athlete}
              setAthlete={setAthlete}
              teamOrBand={teamOrBand}
              setTeamOrBand={setTeamOrBand}
              authenticator={authenticator}
              setAuthenticator={setAuthenticator}
              certNumber={certNumber}
              setCertNumber={setCertNumber}
              sportOrGenre={sportOrGenre}
              setSportOrGenre={setSportOrGenre}
              inscription={inscription}
              setInscription={setInscription}
              size={size}
              setSize={setSize}
              targetNet={targetNet}
              setTargetNet={setTargetNet}
              isWearable={isWearable}
              setIsWearable={setIsWearable}
              isCustomJersey={isCustomJersey}
              setIsCustomJersey={setIsCustomJersey}
              isPickguardSignedGuitar={isPickguardSignedGuitar}
              setIsPickguardSignedGuitar={setIsPickguardSignedGuitar}
              description={description}
              setDescription={setDescription}
              includedInSale={includedInSale}
              setIncludedInSale={setIncludedInSale}
              savingItem={savingItem}
              saveSuccess={saveSuccess}
              handleSaveItem={handleSaveItem}
            />
          )}

          {/* Unit Economics & Margin Strip */}
          <ListingPricingBar item={item} targetNet={targetNet} />

          {/* Collapsible Live Comps & Margin Drawer */}
          <LiveCompsMarginDrawer
            item={item}
            title={title}
            athlete={athlete}
            productType={productType}
            authenticator={authenticator}
            targetNet={targetNet}
            onApplyTargetPrice={val => {
              const rounded = roundTargetNet(val);
              setTargetNet(rounded === '' ? '' : String(rounded));
            }}
          />

          {/* Platform Selection Tabs (Amber Tactical 5-Platform Switcher) */}
          <div className="flex border-b border-slate-800 bg-slate-950/60 pt-2 gap-2 overflow-x-auto rounded-t-xl px-2">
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
              const trackedStatus = trackedRow?.status || (tabId === 'ebay' && item?.ebay_listing_id ? 'Listed' : '');
              return (
                <button
                  key={tabId}
                  onClick={() => setPlatform(tabId)}
                  className={`px-3 sm:px-3.5 py-2 text-xs font-bold border-b-2 transition-all flex items-center gap-1.5 sm:gap-2 whitespace-nowrap shrink-0 cursor-pointer ${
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
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border ${
                      trackedStatus === 'Needs Delist'
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                        : trackedStatus === 'Listed'
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-800 text-slate-300 border-slate-700'
                    }`}>
                      {trackedStatus === 'Needs Delist' ? 'DELIST' : trackedStatus === 'Listed' ? 'LIVE' : trackedStatus.toUpperCase()}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Active Platform Intelligence Bar + Pre-Publish Validation Gate */}
          <div className="glass-card rounded-xl border border-amber-500/25 bg-slate-900/75 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-amber-300">
                    {activePlatformRules.name} Rules Engine
                  </span>
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono tabular-nums bg-slate-950 text-slate-300 border border-slate-800">
                    UTF-16 Title: {activeTitleUtf16}/{activePlatformRules.titleMaxUtf16} (Target {activePlatformRules.titleTargetRange})
                  </span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 border ${
                    activeValidation.passed
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                  }`}>
                    {activeValidation.passed ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}
                    <span>{activeValidation.passed ? 'Pre-Publish Gate Passed' : `${activeValidation.errors.length} Gate Violation(s)`}</span>
                  </span>
                  {activePlatformData.isAiOptimized && (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                      AI Schema Active
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-400">
                  {activePlatformRules.tagline} | Fee Math: <span className="text-slate-300 font-mono">{activePlatformRules.feeFormulaLabel}</span>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {activePlatformData.isAiOptimized && (
                  <button
                    type="button"
                    onClick={() => handleResetPlatformAi(platform)}
                    disabled={aiRunning}
                    className="px-2.5 py-1.5 rounded-xl text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Reset Rule Engine</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleOpenAiWithScope(AI_SCOPE_IDS.FULL_OPTIMIZE)}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 flex items-center gap-1.5 cursor-pointer"
                  title="Open Regenerate with AI preselected to Full optimize"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>AI Full Optimize</span>
                </button>
                <button
                  type="button"
                  onClick={() => copyToClipboard(JSON.stringify(activePayload, null, 2), `${platform}_json`)}
                  className="px-3 py-1.5 rounded-xl text-[11px] font-bold text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 flex items-center gap-1"
                >
                  {copiedField === `${platform}_json` ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedField === `${platform}_json` ? 'JSON Copied!' : 'Copy JSON'}</span>
                </button>
              </div>
            </div>

            {platformAiMsg && (
              <div className={`p-2.5 rounded-lg text-xs flex items-center gap-2 border ${
                platformAiMsg.type === 'success'
                  ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
                  : platformAiMsg.type === 'info'
                    ? 'bg-blue-950/40 text-blue-300 border-blue-800'
                    : 'bg-rose-950/40 text-rose-300 border-rose-800'
              }`}>
                {platformAiMsg.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span className="flex-1">{platformAiMsg.text}</span>
                <button
                  type="button"
                  onClick={() => setPlatformAiMsg(null)}
                  className="text-slate-400 hover:text-slate-200 text-xs px-1"
                >
                  x
                </button>
              </div>
            )}

            {/* Pricing Math & Photo Order Strip */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-1">
              <div className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                  <DollarSign className="w-3 h-3 text-amber-400" />
                  Fee-Adjusted Pricing Guidance
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
                  {activePayload.pricing_guidance && Object.entries(activePayload.pricing_guidance).map(([k, v]) => (
                    <div key={k} className="flex items-center gap-1">
                      <span className="text-slate-500">{k.replace(/_/g, ' ')}:</span>
                      <span className="text-emerald-400 font-bold">
                        {typeof v === 'boolean' ? (v ? 'Yes' : 'No') : `$${v}`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                  <Camera className="w-3 h-3 text-amber-400" />
                  Recommended 4-Photo Sequence
                </div>
                <div className="text-[11px] text-slate-300 leading-snug">
                  {(activePayload.recommended_photo_order || activePlatformRules.photoOrder || []).map((step, i) => (
                    <span key={step} className="mr-2 inline-block">
                      <span className="text-amber-400 font-bold font-mono">{i + 1}.</span> {step}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Live Pre-Publish Checks */}
            <div className="flex flex-wrap gap-1.5 pt-1">
              {(activeValidation.checks || []).map(chk => (
                <span
                  key={chk.id}
                  title={chk.detail}
                  className={`px-2 py-0.5 rounded text-[10px] font-medium border flex items-center gap-1 ${
                    chk.passed
                      ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800/60'
                      : 'bg-rose-950/60 text-rose-300 border-rose-500/50 font-bold'
                  }`}
                >
                  {chk.passed ? <CheckCircle2 className="w-2.5 h-2.5" /> : <AlertCircle className="w-2.5 h-2.5" />}
                  <span>{chk.label}: {chk.detail}</span>
                </span>
              ))}
            </div>
          </div>

          {/* Cross-Channel Tracking & Sync Bar */}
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

          {/* eBay Tab Content */}
          {platform === 'ebay' && (
            <div className="space-y-4">
              {/* 1-Click Publish Directly to eBay Card */}
              <div className="p-4 rounded-xl bg-gradient-to-r from-blue-950/40 via-slate-900/90 to-amber-950/30 border border-blue-500/30 shadow-md space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                        <Globe className="w-4 h-4 text-blue-400" />
                        {publishAction.mode === 'push'
                          ? 'Push to eBay'
                          : (publishAction.mode === 'republish' ? 'Republish to eBay' : 'Publish to eBay')}
                      </span>
                      {item.ebay_listing_id ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                          {publishAction.mode === 'republish' ? `Ended #${item.ebay_listing_id}` : `Listed #${item.ebay_listing_id}`}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20">
                          Ready to Publish
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-300">
                      {publishAction.mode === 'push'
                        ? `Preview and push changes to live eBay listing #${item.ebay_listing_id}. Nothing changes until confirmed.`
                        : (publishAction.mode === 'republish'
                          ? `Previous listing #${item.ebay_listing_id} ended. Republishing creates a new listing after confirmation.`
                          : 'Publishes a new live listing on eBay with description, category, specs, and policies.')}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    {item.ebay_listing_id && (
                      <a
                        href={`https://www.ebay.com/itm/${item.ebay_listing_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 rounded-xl text-xs font-semibold text-cyan-300 bg-cyan-950/40 hover:bg-cyan-900/40 border border-cyan-500/30 transition-colors flex items-center gap-1.5"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>View on eBay.com</span>
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handlePublishToEbay}
                      disabled={publishingEbay}
                      className="px-4 py-2 rounded-xl text-xs font-bold text-slate-950 bg-gradient-to-r from-blue-400 via-amber-300 to-amber-400 hover:from-blue-300 hover:to-amber-200 disabled:opacity-50 disabled:cursor-not-allowed transition-all flex items-center gap-2 shadow-lg shadow-blue-500/10 cursor-pointer"
                    >
                      {publishingEbay ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin text-slate-950" />
                          <span>{publishAction.mode === 'push' ? 'Preparing Push...' : 'Publishing to eBay...'}</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-4 h-4 text-slate-950" />
                          <span>{publishAction.label}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {hasPolicyOptions && !isConditionAllowed && (
                  <div className="p-2.5 rounded-lg bg-amber-950/50 border border-amber-500/40 text-amber-200 text-[11px] flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words">
                      {`Condition "${condition}" is not allowed for this eBay category. Allowed: ${allowedPolicyLabels.join(', ')}.`}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleApplyPolicyCondition(suggestedPolicyLabel)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-400/20 text-amber-100 border border-amber-400/40 hover:bg-amber-400/30 shrink-0 cursor-pointer"
                    >
                      {`Use ${suggestedPolicyLabel}`}
                    </button>
                  </div>
                )}

                {hasPolicyOptions && conditionRequiresDescriptors && isConditionAllowed && conditionDescriptorDefs.length === 0 && (
                  <div className="p-2.5 rounded-lg bg-sky-950/40 border border-sky-500/30 text-sky-200 text-[11px] min-w-0 break-words">
                    eBay may require card or coin condition descriptors for this category. Add them in eBay Seller Hub after publishing.
                  </div>
                )}

                {publishResult && (
                  <div className={`p-3 rounded-lg text-xs flex items-center justify-between gap-2 border ${
                    publishResult.success
                      ? 'bg-emerald-950/60 text-emerald-200 border-emerald-500/40'
                      : 'bg-rose-950/60 text-rose-200 border-rose-500/40'
                  }`}>
                    <div className="flex items-center gap-2">
                      {publishResult.success ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                      ) : (
                        <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
                      )}
                      <span className="whitespace-pre-line min-w-0 break-words">
                        {publishResult.success
                          ? `Successfully ${publishResult.action === 'revised' ? 'updated' : 'created'} eBay listing #${publishResult.listing_id}!${publishResult.warning ? ` (${publishResult.warning})` : ''}`
                          : (Array.isArray(publishResult.errorLines) && publishResult.errorLines.length > 0
                            ? publishResult.errorLines.join('\n')
                            : (publishResult.error || 'Failed to publish listing to eBay'))}
                      </span>
                    </div>
                    {publishResult.success && publishResult.ebay_url && (
                      <a
                        href={publishResult.ebay_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 font-bold flex items-center gap-1 whitespace-nowrap"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>View Live Listing ↗</span>
                      </a>
                    )}
                  </div>
                )}
              </div>

              {/* Interactive 80-Char eBay SEO Title Builder */}
              <EbayTitleBuilder
                item={item}
                options={generationOptions}
                activeTitle={curEbay.title}
                defaultTitle={baseEbay.title}
                customTitle={customEbayTitle}
                onChangeCustomTitle={setCustomEbayTitle}
                onCopyTitle={t => copyToClipboard(t, 'ebay_title')}
                copied={copiedField === 'ebay_title'}
                onOpenAiTitleSuggestions={() => handleOpenAiWithScope(AI_SCOPE_IDS.TITLE_SUGGESTIONS)}
              />

              {/* eBay API Live Pull, Taxonomy Item Specifics & Seller Policies */}
              <EbayIntelligenceDrawer
                item={item}
                title={title}
                productType={productType}
                brand={brand}
                specs={specs}
                condition={condition}
                conditionHeader={conditionHeader}
                targetNet={targetNet}
                athlete={athlete}
                teamOrBand={teamOrBand}
                sportOrGenre={sportOrGenre}
                authenticator={authenticator}
                certNumber={certNumber}
                inscription={inscription}
                size={size}
                isWearable={isWearable}
                isCustomJersey={isCustomJersey}
                isPickguardSignedGuitar={isPickguardSignedGuitar}
                ebayCategoryId={ebayCategoryId}
                ebayCategoryPath={ebayCategoryPath}
                onChangeEbayCategory={handleChangeCategory}
                shippingPolicy={shippingPolicy}
                returnPolicy={returnPolicy}
                onChangeShippingPolicy={setShippingPolicy}
                onChangeReturnPolicy={setReturnPolicy}
                onApplyLiveSnapshot={handleApplyLiveSnapshot}
                onUpsertSpec={handleUpsertSpec}
              />

              {/* Preview & Copy Controls */}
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

          {/* Facebook Marketplace / Local Pickup Tab Content */}
          {platform === 'facebook' && (
            <FacebookListingPanel
              item={item}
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
              hasCustomTitle={Boolean(customChannelTitles.facebook?.trim())}
              onResetCustomTitle={() => handleResetCustomChannelTitle('facebook')}
            />
          )}

          {/* Whatnot / Mercari / Reverb Panels */}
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
              onResetCustomTitle={handleResetCustomChannelTitle}
            />
          )}
        </div>
        <div className="flex flex-col-reverse sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 px-4 py-3 sm:px-6 sm:py-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-800 bg-slate-900/50 text-xs shrink-0">
          <div className="flex flex-wrap items-center gap-3">
            <a
              href="https://www.ebay.com/sl/prelist/suggest"
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-400 hover:text-blue-300 flex items-center gap-1 font-medium"
            >
              eBay Sell Hub ↗
            </a>
            <a
              href="https://www.facebook.com/marketplace/create/item"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sky-400 hover:text-sky-300 flex items-center gap-1 font-medium"
            >
              FB Marketplace ↗
            </a>
            <a
              href="https://www.mercari.com/sell/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-purple-400 hover:text-purple-300 flex items-center gap-1 font-medium"
            >
              Mercari ↗
            </a>
            <a
              href="https://www.whatnot.com"
              target="_blank"
              rel="noopener noreferrer"
              className="text-amber-400 hover:text-amber-300 flex items-center gap-1 font-medium"
            >
              Whatnot ↗
            </a>
            <a
              href="https://reverb.com/sell"
              target="_blank"
              rel="noopener noreferrer"
              className="text-orange-400 hover:text-orange-300 flex items-center gap-1 font-medium"
            >
              Reverb ↗
            </a>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onBackToItemDetails || onClose}
              className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-200 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors cursor-pointer flex items-center gap-1.5"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Item Details</span>
            </button>
            <button
              type="button"
              onClick={handleSaveItem}
              disabled={savingItem}
              className="px-4 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/30 disabled:opacity-50"
              title="Save all changes to item in database"
            >
              {savingItem ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : saveSuccess ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Save className="w-3.5 h-3.5" />}
              <span>{savingItem ? 'Saving Changes...' : saveSuccess ? 'Saved to Item!' : 'Save Item Details'}</span>
            </button>
            <button
              onClick={onClose}
              className="px-4 py-1.5 rounded-xl text-xs font-bold text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>

      <SyncDiffModal
        isOpen={pushDiffOpen}
        item={pushDiffItem || item}
        direction="push"
        pushPatch={pushDiffPatch}
        onClose={() => {
          setPushDiffOpen(false);
          setPushDiffItem(null);
        }}
        onApplied={(res) => {
          setPushDiffOpen(false);
          setPushDiffItem(null);
          setPublishResult({
            success: true,
            action: 'pushed',
            listing_id: res?.listing_id || item.ebay_listing_id,
            ebay_url: item.ebay_listing_id ? `https://www.ebay.com/itm/${item.ebay_listing_id}` : undefined,
            warning: res?.no_changes ? 'No changes needed on eBay.' : undefined
          });
          if (onItemUpdated && res?.item) {
            onItemUpdated(res.item);
          }
        }}
      />

      <ConfirmModal
        isOpen={republishConfirmOpen}
        title="Confirm Republish to eBay"
        message={`This item was previously listed as eBay listing #${publishAction.oldListingId || item.ebay_listing_id}. Republishing creates a NEW listing on eBay and will duplicate #${publishAction.oldListingId || item.ebay_listing_id} if it is still active. Confirm you want to republish?`}
        confirmLabel={`Republish to eBay (old #${publishAction.oldListingId || item.ebay_listing_id})`}
        variant="warning"
        zIndexClass="z-[80]"
        loading={publishingEbay}
        onConfirm={async () => {
          setRepublishConfirmOpen(false);
          await executePublishToEbay({
            forceNew: true,
            confirmDuplicateListingId: String(publishAction.oldListingId || item.ebay_listing_id || '')
          });
        }}
        onCancel={() => setRepublishConfirmOpen(false)}
      />
    </div>
  );
}
