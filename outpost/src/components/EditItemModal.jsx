import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { getItem, updateItem, saveComp, getComps, fetchLiveComps, getActiveEbayListings, syncEbayItem, fetchEbayItemAnalytics, fetchEbayItemDetail } from '../utils/auctionApi';
import { computeFeeBreakdown } from '../utils/feeEngine';
import { roundPrice, round2 } from '../utils/formulaPreview';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT
} from '../../functions/utils/constants.js';
import { cleanEbaySearchQuery, buildStructuredCompQuery } from '../utils/ebaySearch';
import { ALL_ITEM_CATEGORIES } from '../utils/itemCategories';

// Subcomponents
import { EditModalHeader } from './edit/EditModalHeader';
import { EditModalFooter } from './edit/EditModalFooter';
import { EditTabNav } from './edit/EditTabNav';
import { EditTabFinancials } from './edit/EditTabFinancials';
import { EditTabDetails } from './edit/EditTabDetails';
import { EditTabComps } from './edit/EditTabComps';
import { EditTabPerformance } from './edit/EditTabPerformance';
import { EditTabVineScout } from './edit/EditTabVineScout';
import { ConfirmModal } from './ui/ConfirmModal';
import { resolvePlatformSaleDefaults } from '../utils/platformSaleDefaults';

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

const EMPTY_FORM = {
  item_name: '',
  sku: '',
  category: '',
  item_subtype: '',
  sport_genre: '',
  athlete_person: '',
  quantity: 1,
  best_listing_window: '',
  notes: '',
  // Condition, Prep, Framing & Sourcing (Migration 0014)
  item_condition: '',
  condition_notes: '',
  auth_type: '',
  prep_status: 'Ready',
  framing_status: '',
  source_vendor: '',
  source_lot_ref: '',
  storage_location: '',
  // Costs
  unit_price: '',
  true_total_cost: '',
  // Listing & Status
  status: 'Available',
  listing_format: 'Fixed Price',
  listing_status: 'Draft',
  platform: 'eBay',
  platform_fee_pct: String(DEFAULT_PLATFORM_FEE_PCT * 100),
  platform_flat_fee: DEFAULT_PLATFORM_FLAT_FEE.toFixed(2),
  est_shipping_cost: '0.00',
  buyer_shipping_cost: '0.00',
  // Pricing
  current_list_price: '',
  buy_it_now_price: '',
  floor_price: '',
  actual_sell_price: '',
  target_margin_pct: String(DEFAULT_TARGET_MARGIN_PCT * 100),
  ebay_promoted_rate: '',
  // Dates
  purchase_date: '',
  date_acquired: '',
  date_listed: '',
  date_sold: '',
  // Auth & Sync
  authenticator: '',
  cert_number: '',
  cert_verification_url: '',
  cert_verified: false,
  ebay_listing_id: '',
  // Memorabilia, Sizing & Platform Guardrails
  brand: '',
  model: '',
  included_in_sale: '',
  team_or_band: '',
  inscription: '',
  size: '',
  is_wearable: false,
  is_custom_jersey: false,
  is_pickguard_guitar: false,
  target_net: '',
  // Category-specific memorabilia & product attributes
  color: '',
  // Phase 2: item_type, add-on costs & package dimensions
  item_type: '',
  addon_cost: 0,
  upc: '',
  weight_oz: '',
  pkg_length_in: '',
  pkg_width_in: '',
  pkg_height_in: '',
  addon_auth_cost: '',
  addon_framing_cost: '',
  addon_case_cost: '',
  addon_notes: '',
  ink_color: '',
  signed_surface: '',
  signature_location: '',
  dimensions: '',
  frame_dimensions: '',
  jersey_style: '',
  colorway: '',
  jersey_number: '',
  equipment_model: '',
  case_included: false,
  guitar_type: '',
  instrument_finish: '',
  media_format: '',
  album_title: '',
  media_included: true,
  photo_finish: '',
  card_year: '',
  card_set: '',
  card_number: '',
  parallel_serial: '',
  card_grade: '',
  auto_grade: '',
  specs: '',
  features: '',
  condition_header: '',
  condition_subheader: '',
  compatibility: '',
  // VineScout / Amazon Vine Link
  is_vinescout: false,
  asin: '',
  order_id: '',
  etv: '',
  tax_cost: ''
};

function buildFormFromItem(item) {
  let parsedAttrs = {};
  if (item.attributes) {
    try {
      parsedAttrs = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : (item.attributes || {});
    } catch (_) {}
  }

  const combinedText = `${item.item_name || ''} ${item.category || ''} ${item.notes || ''}`.toLowerCase();
  const detectedWearable = /\b(jersey|shirt|t-shirt|hoodie|jacket|hat|cap)\b/.test(combinedText);
  const detectedCustomJersey = /\bcustom\b/.test(combinedText) && /\bjersey\b/.test(combinedText);
  const detectedPickguard = /\b(pickguard|pick guard)\b/.test(combinedText) && /\bguitar\b/.test(combinedText);

  return {
    item_name: item.item_name || '',
    sku: item.sku || '',
    category: item.category || '',
    item_subtype: item.item_subtype || '',
    sport_genre: item.sport_genre || parsedAttrs.sport_genre || '',
    athlete_person: item.athlete_person || parsedAttrs.athlete_person || '',
    quantity: item.quantity != null ? item.quantity : 1,
    best_listing_window: item.best_listing_window || '',
    notes: item.notes || '',

    // Condition, Prep, Framing & Sourcing
    item_condition: item.item_condition || item.condition || parsedAttrs.condition || '',
    condition_notes: item.condition_notes || '',
    auth_type: item.auth_type || parsedAttrs.auth_type || '',
    prep_status: item.prep_status || 'Ready',
    framing_status: item.framing_status || '',
    source_vendor: item.source_vendor || '',
    source_lot_ref: item.source_lot_ref || parsedAttrs.source_lot_ref || '',
    storage_location: item.storage_location || '',

    unit_price: item.unit_price != null ? Number(item.unit_price).toFixed(2) : '',
    true_total_cost: item.true_total_cost != null ? Number(item.true_total_cost).toFixed(2) : '',

    status: item.status || 'Available',
    listing_format: item.listing_format || 'Fixed Price',
    listing_status: item.listing_status || (item.status === 'Listed' ? 'Active' : item.status === 'Sold' ? 'Sold' : 'Draft'),
    platform: item.platform || 'eBay',
    platform_fee_pct: item.platform_fee_pct != null
      ? String(parseFloat((Number(item.platform_fee_pct) * 100).toFixed(2)))
      : String(DEFAULT_PLATFORM_FEE_PCT * 100),
    platform_flat_fee: item.platform_flat_fee != null
      ? Number(item.platform_flat_fee).toFixed(2)
      : DEFAULT_PLATFORM_FLAT_FEE.toFixed(2),
    est_shipping_cost: item.est_shipping_cost != null
      ? Number(item.est_shipping_cost).toFixed(2)
      : '0.00',
    buyer_shipping_cost: item.buyer_shipping_cost != null
      ? Number(item.buyer_shipping_cost).toFixed(2)
      : (item.shipping_charged != null ? Number(item.shipping_charged).toFixed(2) : '0.00'),

    current_list_price: item.current_list_price != null ? Number(item.current_list_price).toFixed(2) : '',
    buy_it_now_price: item.buy_it_now_price != null ? Number(item.buy_it_now_price).toFixed(2) : '',
    floor_price: item.floor_price != null ? Number(item.floor_price).toFixed(2) : '',
    actual_sell_price: item.actual_sell_price != null ? Number(item.actual_sell_price).toFixed(2) : '',
    target_margin_pct: item.target_margin_pct != null
      ? String(parseFloat((Number(item.target_margin_pct) * 100).toFixed(2)))
      : String(DEFAULT_TARGET_MARGIN_PCT * 100),
    ebay_promoted_rate: (item.ebay_promoted_rate != null && Number(item.ebay_promoted_rate) > 0)
      ? String(item.ebay_promoted_rate)
      : (item.boost_pct != null && Number(item.boost_pct) > 0 ? String(parseFloat((Number(item.boost_pct) * 100).toFixed(2))) : ''),

    purchase_date: item.purchase_date || item.date_acquired || '',
    date_acquired: item.date_acquired || item.purchase_date || '',
    date_listed: item.date_listed || '',
    date_sold: item.date_sold || '',

    authenticator: (item.authenticator || parsedAttrs.authenticator) ? String(item.authenticator || parsedAttrs.authenticator).replace(/#.*$/, '').trim() : '',
    cert_number: item.cert_number || parsedAttrs.cert_number || '',
    cert_verification_url: item.cert_verification_url || parsedAttrs.cert_verification_url || '',
    cert_verified: Boolean(item.cert_verified || (item.attributes && (typeof item.attributes === 'string' ? item.attributes.includes('"cert_verified":true') : item.attributes?.cert_verified))),
    ebay_listing_id: item.ebay_listing_id || '',

    // Memorabilia, Sizing & Platform Guardrails
    brand: item.brand || parsedAttrs.brand || '',
    model: item.model || parsedAttrs.model || '',
    included_in_sale: item.included_in_sale || parsedAttrs.included_in_sale || '',
    team_or_band: item.team_or_band || parsedAttrs.team_or_band || '',
    inscription: item.inscription || parsedAttrs.inscription || '',
    size: item.size || parsedAttrs.size || '',
    is_wearable: Boolean(item.is_wearable ?? parsedAttrs.is_wearable ?? detectedWearable),
    is_custom_jersey: Boolean(item.is_custom_jersey ?? parsedAttrs.is_custom_jersey ?? detectedCustomJersey),
    is_pickguard_guitar: Boolean(item.is_pickguard_guitar ?? parsedAttrs.is_pickguard_guitar ?? detectedPickguard),
    target_net: item.target_net != null ? String(item.target_net) : (parsedAttrs.target_net != null ? String(parsedAttrs.target_net) : ''),

    // Category-specific memorabilia & product attributes
    color: item.color || parsedAttrs.color || '',
    ink_color: item.ink_color || parsedAttrs.ink_color || '',
    signed_surface: item.signed_surface || parsedAttrs.signed_surface || '',
    signature_location: item.signature_location || parsedAttrs.signature_location || '',
    dimensions: item.dimensions || parsedAttrs.dimensions || '',
    frame_dimensions: item.frame_dimensions || parsedAttrs.frame_dimensions || '',
    jersey_style: item.jersey_style || parsedAttrs.jersey_style || (detectedCustomJersey ? 'Custom Stitched' : ''),
    colorway: item.colorway || parsedAttrs.colorway || '',
    jersey_number: item.jersey_number || parsedAttrs.jersey_number || '',
    equipment_model: item.equipment_model || parsedAttrs.equipment_model || '',
    case_included: Boolean(item.case_included ?? parsedAttrs.case_included ?? false),
    guitar_type: item.guitar_type || parsedAttrs.guitar_type || (detectedPickguard ? 'Display Acoustic (38")' : ''),
    instrument_finish: item.instrument_finish || parsedAttrs.instrument_finish || '',
    media_format: item.media_format || parsedAttrs.media_format || '',
    album_title: item.album_title || parsedAttrs.album_title || '',
    media_included: (item.media_included ?? parsedAttrs.media_included) !== undefined ? Boolean(item.media_included ?? parsedAttrs.media_included) : true,
    photo_finish: item.photo_finish || parsedAttrs.photo_finish || '',
    card_year: item.card_year || parsedAttrs.card_year || '',
    card_set: item.card_set || parsedAttrs.card_set || '',
    card_number: item.card_number || parsedAttrs.card_number || '',
    parallel_serial: item.parallel_serial || parsedAttrs.parallel_serial || '',
    card_grade: item.card_grade || parsedAttrs.card_grade || '',
    auto_grade: item.auto_grade || parsedAttrs.auto_grade || '',
    specs: typeof parsedAttrs.specs === 'object' && parsedAttrs.specs
      ? Object.entries(parsedAttrs.specs).map(([k, v]) => `${k}: ${v}`).join('\n')
      : (parsedAttrs.specs || ''),
    features: Array.isArray(parsedAttrs.features) ? parsedAttrs.features.join('\n') : (parsedAttrs.features || ''),
    condition_header: parsedAttrs.condition_header || '',
    condition_subheader: parsedAttrs.condition_subheader || '',
    compatibility: parsedAttrs.compatibility || '',

    // VineScout / Amazon Vine
    is_vinescout: Boolean(item.is_vinescout || item.is_amazon || (item.invoice_ref && item.invoice_ref.startsWith('AMAZON-')) || item.asin),
    asin: item.asin || '',
    order_id: item.order_id || '',
    etv: item.etv != null ? String(item.etv) : '',
    tax_cost: item.tax_cost != null ? String(item.tax_cost) : '',

    // Phase 2: item_type, add-on costs & package dimensions
    item_type: item.item_type || '',
    addon_cost: Number(item.addon_cost) || 0,
    upc: item.upc || parsedAttrs.upc || '',
    weight_oz: (item.weight_oz ?? parsedAttrs.weight_oz) != null ? String(item.weight_oz ?? parsedAttrs.weight_oz) : '',
    pkg_length_in: (item.pkg_length_in ?? parsedAttrs.pkg_length_in) != null ? String(item.pkg_length_in ?? parsedAttrs.pkg_length_in) : '',
    pkg_width_in: (item.pkg_width_in ?? parsedAttrs.pkg_width_in) != null ? String(item.pkg_width_in ?? parsedAttrs.pkg_width_in) : '',
    pkg_height_in: (item.pkg_height_in ?? parsedAttrs.pkg_height_in) != null ? String(item.pkg_height_in ?? parsedAttrs.pkg_height_in) : '',
    addon_auth_cost: (item.addon_auth_cost ?? parsedAttrs.addon_auth_cost) != null ? String(item.addon_auth_cost ?? parsedAttrs.addon_auth_cost) : '',
    addon_framing_cost: (item.addon_framing_cost ?? parsedAttrs.addon_framing_cost) != null ? String(item.addon_framing_cost ?? parsedAttrs.addon_framing_cost) : '',
    addon_case_cost: (item.addon_case_cost ?? parsedAttrs.addon_case_cost) != null ? String(item.addon_case_cost ?? parsedAttrs.addon_case_cost) : '',
    addon_notes: item.addon_notes || parsedAttrs.addon_notes || ''
  };
}

function buildItemPayloadFromForm(form) {
  return {
    item_name: form.item_name.trim(),
    sku: form.sku?.trim() || null,
    category: form.category || null,
    item_subtype: form.item_subtype?.trim() || null,
    sport_genre: form.sport_genre?.trim() || null,
    athlete_person: form.athlete_person?.trim() || null,
    quantity: parseInt(form.quantity, 10) || 1,
    best_listing_window: form.best_listing_window?.trim() || null,
    notes: form.notes?.trim() || null,

    // Condition, Prep, Framing & Sourcing
    item_condition: form.item_condition?.trim() || null,
    condition_notes: form.condition_notes?.trim() || null,
    auth_type: form.auth_type?.trim() || null,
    prep_status: form.prep_status?.trim() || 'Ready',
    framing_status: form.framing_status?.trim() || null,
    source_vendor: form.source_vendor?.trim() || null,
    source_lot_ref: form.source_lot_ref?.trim() || null,
    storage_location: form.storage_location?.trim() || null,

    unit_price: form.unit_price !== '' ? round2(form.unit_price) : 0,
    true_total_cost: form.true_total_cost !== '' && form.true_total_cost != null ? round2(form.true_total_cost) : undefined,

    status: form.status,
    listing_format: form.listing_format || null,
    listing_status: form.listing_status || null,
    platform: form.platform || null,
    platform_fee_pct: form.platform_fee_pct !== '' ? parseFloat(form.platform_fee_pct) / 100 : DEFAULT_PLATFORM_FEE_PCT,
    platform_flat_fee: form.platform_flat_fee !== '' ? parseFloat(form.platform_flat_fee) : DEFAULT_PLATFORM_FLAT_FEE,
    est_shipping_cost: form.est_shipping_cost !== '' ? round2(form.est_shipping_cost) : 0,
    buyer_shipping_cost: form.buyer_shipping_cost !== '' ? round2(form.buyer_shipping_cost) : 0,

    current_list_price: form.current_list_price !== '' ? round2(form.current_list_price) : null,
    buy_it_now_price: form.buy_it_now_price !== '' ? round2(form.buy_it_now_price) : null,
    floor_price: form.floor_price !== '' ? round2(form.floor_price) : null,
    actual_sell_price: form.actual_sell_price !== '' ? round2(form.actual_sell_price) : null,
    target_margin_pct: form.target_margin_pct !== '' ? parseFloat(form.target_margin_pct) / 100 : DEFAULT_TARGET_MARGIN_PCT,

    ebay_promoted_rate: form.ebay_promoted_rate !== '' ? parseFloat(form.ebay_promoted_rate) : null,
    boost_pct: form.ebay_promoted_rate !== '' ? (parseFloat(form.ebay_promoted_rate) / 100) : 0,

    purchase_date: form.purchase_date || form.date_acquired || null,
    date_acquired: form.date_acquired || form.purchase_date || null,
    date_listed: form.date_listed || null,
    date_sold: form.date_sold || null,

    authenticator: form.authenticator || null,
    cert_number: form.cert_number?.trim() || null,
    cert_verification_url: form.cert_verification_url || null,
    cert_verified: Boolean(form.cert_verified),
    ebay_listing_id: form.ebay_listing_id?.trim() || null,
    image_url: form.image_url?.trim() || undefined,
    image_urls: Array.isArray(form.image_urls) ? form.image_urls : undefined,

    // Platform Guardrails & Memorabilia metadata
    brand: form.brand?.trim() || null,
    model: form.model?.trim() || null,
    included_in_sale: form.included_in_sale?.trim() || null,
    team_or_band: form.team_or_band?.trim() || null,
    inscription: form.inscription?.trim() || null,
    size: form.size?.trim() || null,
    is_wearable: Boolean(form.is_wearable),
    is_custom_jersey: Boolean(form.is_custom_jersey),
    is_pickguard_guitar: Boolean(form.is_pickguard_guitar),
    target_net: (form.target_net !== '' && form.target_net != null) ? parseFloat(form.target_net) : null,

    // Category-specific memorabilia & product attributes
    color: form.color?.trim() || null,
    ink_color: form.ink_color?.trim() || null,
    signed_surface: form.signed_surface?.trim() || null,
    signature_location: form.signature_location?.trim() || null,
    dimensions: form.dimensions?.trim() || null,
    frame_dimensions: form.frame_dimensions?.trim() || null,
    jersey_style: form.jersey_style?.trim() || null,
    colorway: form.colorway?.trim() || null,
    jersey_number: form.jersey_number?.trim() || null,
    equipment_model: form.equipment_model?.trim() || null,
    case_included: Boolean(form.case_included),
    guitar_type: form.guitar_type?.trim() || null,
    instrument_finish: form.instrument_finish?.trim() || null,
    media_format: form.media_format?.trim() || null,
    album_title: form.album_title?.trim() || null,
    media_included: Boolean(form.media_included),
    photo_finish: form.photo_finish?.trim() || null,
    card_year: form.card_year?.trim() || null,
    card_set: form.card_set?.trim() || null,
    card_number: form.card_number?.trim() || null,
    parallel_serial: form.parallel_serial?.trim() || null,
    card_grade: form.card_grade?.trim() || null,
    auto_grade: form.auto_grade?.trim() || null,

    // VineScout / Amazon Vine fields
    is_vinescout: Boolean(form.is_vinescout),
    asin: form.asin?.trim() || null,
    order_id: form.order_id?.trim() || null,
    etv: form.etv !== '' && form.etv != null ? parseFloat(form.etv) : null,
    tax_cost: form.tax_cost !== '' && form.tax_cost != null ? parseFloat(form.tax_cost) : null,

    // Phase 2: item_type, add-on costs & package dimensions
    item_type: form.item_type || undefined,
    upc: form.upc?.trim() || null,
    weight_oz: form.weight_oz !== '' && form.weight_oz != null ? parseFloat(form.weight_oz) : null,
    pkg_length_in: form.pkg_length_in !== '' && form.pkg_length_in != null ? parseFloat(form.pkg_length_in) : null,
    pkg_width_in: form.pkg_width_in !== '' && form.pkg_width_in != null ? parseFloat(form.pkg_width_in) : null,
    pkg_height_in: form.pkg_height_in !== '' && form.pkg_height_in != null ? parseFloat(form.pkg_height_in) : null,
    addon_auth_cost: form.addon_auth_cost !== '' && form.addon_auth_cost != null ? parseFloat(form.addon_auth_cost) : null,
    addon_framing_cost: form.addon_framing_cost !== '' && form.addon_framing_cost != null ? parseFloat(form.addon_framing_cost) : null,
    addon_case_cost: form.addon_case_cost !== '' && form.addon_case_cost != null ? parseFloat(form.addon_case_cost) : null,
    addon_notes: form.addon_notes?.trim() || null,
    ...(form.specs?.trim() ? { specs: form.specs.trim() } : {}),
    ...(form.features?.trim() ? { features: form.features.trim() } : {}),
    ...(form.condition_header?.trim() ? { condition_header: form.condition_header.trim() } : {}),
    ...(form.condition_subheader?.trim() ? { condition_subheader: form.condition_subheader.trim() } : {}),
    ...(form.compatibility?.trim() ? { compatibility: form.compatibility.trim() } : {})
  };
}

export function EditItemModal({
  isOpen,
  item,
  categoryOptions = [],
  platformOptions = [],
  onClose,
  onUpdated,
  onOpenCopyModal,
  initialTab = 'financial',
  externalSyncVersion = 0,
  suppressEscape = false
}) {
  const [activeTab, setActiveTab] = useState(initialTab === 'listing_pricing' ? 'financial' : (initialTab || 'financial'));
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const [form, setForm] = useState(EMPTY_FORM);
  const [initialForm, setInitialForm] = useState(EMPTY_FORM);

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

  // Completed sale & reconciled fee ledger state
  const [saleData, setSaleData] = useState(null);
  const [reconData, setReconData] = useState(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);

  // Auto-saving state for immediate seller assumption synchronization
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoSavedTime, setAutoSavedTime] = useState(null);
  // T-11 item 9: auto-save failures were swallowed by console.warn only, so a
  // rejected partial update was invisible. These are surfaced in the header.
  const [autoSaveError, setAutoSaveError] = useState('');
  const autoSaveTimerRef = useRef(null);
  const pendingAutoSaveRef = useRef(null);

  const autoSaveField = useCallback(async (fieldName, value) => {
    if (!item?.id) return;
    try {
      setAutoSaving(true);
      setAutoSaveError('');
      const parsedVal = value === '' ? 0 : parseFloat(value);
      const payload = {
        [fieldName]: fieldName === 'target_margin_pct' ? (parsedVal / 100) : parsedVal
      };
      const res = await updateItem(item.id, payload);
      if (res?.item || res) {
        const merged = { ...item, ...payload, ...(res.item || res) };
        if (onUpdated) onUpdated(item.id, merged);
        setInitialForm(prev => ({ ...prev, [fieldName]: value }));
        setAutoSavedTime(Date.now());
      }
    } catch (e) {
      const msg = e?.message || 'Auto-save failed';
      console.warn('[EditItemModal] Auto-save error:', e);
      setAutoSaveError(`Could not save ${fieldName.replace(/_/g, ' ')}: ${msg}`);
    } finally {
      setAutoSaving(false);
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

  const fmtCompVal = (val) => (val != null && val !== '' && !isNaN(Number(val)) && Number(val) > 0) ? Number(val).toFixed(2) : '';

  const lastItemIdRef = useRef(null);
  const fetchedCompItemIdRef = useRef(null);

  // Reset tracking when modal closes
  useEffect(() => {
    if (!isOpen) {
      lastItemIdRef.current = null;
      fetchedCompItemIdRef.current = null;
    }
  }, [isOpen]);

  // Populate form only when modal opens for a new item
  useEffect(() => {
    if (!isOpen || !item) return;

    if (item.id !== lastItemIdRef.current) {
      lastItemIdRef.current = item.id;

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
      setActiveTab(initialTab === 'listing_pricing' ? 'financial' : (initialTab || 'financial'));

      // Start search empty so all active store listings are visible immediately
      setEbaySearch('');
      if (item.status !== 'Sold' && item.status !== 'Returned / Refunded') {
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
  }, [isOpen, item?.id, initialTab]);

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

  // Dirty state calculation
  const isDirty = useMemo(() => {
    return JSON.stringify(form) !== JSON.stringify(initialForm);
  }, [form, initialForm]);

  const handleOpenCopyModal = useCallback(() => {
    if (!onOpenCopyModal || !item) return;
    const draftPayload = buildItemPayloadFromForm(form);
    let existingAttrs = {};
    if (item.attributes) {
      try {
        existingAttrs = typeof item.attributes === 'string'
          ? JSON.parse(item.attributes)
          : (item.attributes || {});
      } catch (_) {}
    }
    const mergedAttributes = {
      ...existingAttrs,
      brand: draftPayload.brand,
      model: draftPayload.model,
      included_in_sale: draftPayload.included_in_sale,
      team_or_band: draftPayload.team_or_band,
      inscription: draftPayload.inscription,
      size: draftPayload.size,
      is_wearable: draftPayload.is_wearable,
      is_custom_jersey: draftPayload.is_custom_jersey,
      is_pickguard_guitar: draftPayload.is_pickguard_guitar,
      target_net: draftPayload.target_net,
      condition: draftPayload.item_condition,
      auth_type: draftPayload.auth_type,
      color: draftPayload.color,
      ink_color: draftPayload.ink_color,
      signed_surface: draftPayload.signed_surface,
      signature_location: draftPayload.signature_location,
      dimensions: draftPayload.dimensions,
      frame_dimensions: draftPayload.frame_dimensions,
      source_lot_ref: draftPayload.source_lot_ref,
      jersey_style: draftPayload.jersey_style,
      colorway: draftPayload.colorway,
      jersey_number: draftPayload.jersey_number,
      equipment_model: draftPayload.equipment_model,
      case_included: draftPayload.case_included,
      guitar_type: draftPayload.guitar_type,
      instrument_finish: draftPayload.instrument_finish,
      media_format: draftPayload.media_format,
      album_title: draftPayload.album_title,
      media_included: draftPayload.media_included,
      photo_finish: draftPayload.photo_finish,
      card_year: draftPayload.card_year,
      card_set: draftPayload.card_set,
      card_number: draftPayload.card_number,
      parallel_serial: draftPayload.parallel_serial,
      card_grade: draftPayload.card_grade,
      auto_grade: draftPayload.auto_grade,
      asin: draftPayload.asin,
      order_id: draftPayload.order_id,
      is_vinescout: draftPayload.is_vinescout,
      etv: draftPayload.etv,
      tax_cost: draftPayload.tax_cost,
      cert_verified: draftPayload.cert_verified,
      upc: draftPayload.upc,
      weight_oz: draftPayload.weight_oz,
      pkg_length_in: draftPayload.pkg_length_in,
      pkg_width_in: draftPayload.pkg_width_in,
      pkg_height_in: draftPayload.pkg_height_in,
      addon_auth_cost: draftPayload.addon_auth_cost,
      addon_framing_cost: draftPayload.addon_framing_cost,
      addon_case_cost: draftPayload.addon_case_cost,
      addon_notes: draftPayload.addon_notes,
      ...(draftPayload.specs ? { specs: draftPayload.specs } : {}),
      ...(draftPayload.features ? { features: draftPayload.features } : {}),
      ...(draftPayload.condition_header ? { condition_header: draftPayload.condition_header } : {}),
      ...(draftPayload.condition_subheader ? { condition_subheader: draftPayload.condition_subheader } : {}),
      ...(draftPayload.compatibility ? { compatibility: draftPayload.compatibility } : {}),
      ...(draftPayload.image_url ? { image_url: draftPayload.image_url } : {}),
      ...(Array.isArray(draftPayload.image_urls) ? { image_urls: draftPayload.image_urls } : {})
    };
    const cleanPayload = Object.fromEntries(
      Object.entries(draftPayload).filter(([, v]) => v !== undefined)
    );
    onOpenCopyModal({
      ...item,
      ...cleanPayload,
      attributes: mergedAttributes
    }, isDirty);
  }, [onOpenCopyModal, item, form, isDirty]);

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
        est_shipping_cost: '0.00',
        buyer_shipping_cost: '0.00',
        ebay_promoted_rate: ''
      } : {})
    }));
  };

  const handleSyncWithEbay = async (targetListingId = null, targetPromotedRate = null) => {
    const listingIdToSync = targetListingId || form.ebay_listing_id;
    if (!listingIdToSync) return;
    setSyncingEbay(true);
    setError('');
    setSuccess('');
    try {
      const rateToSync = targetPromotedRate != null ? targetPromotedRate : form.ebay_promoted_rate;
      const res = await syncEbayItem(item.id, listingIdToSync, rateToSync);
      if (res?.item) {
        const it = res.item;
        const liveListing = res.liveListing || {};
        const syncPromotedRate = (it.ebay_promoted_rate != null && Number(it.ebay_promoted_rate) > 0)
          ? String(it.ebay_promoted_rate)
          : (liveListing.promoted_rate != null && Number(liveListing.promoted_rate) > 0
              ? String(liveListing.promoted_rate)
              : (Number(rateToSync) > 0 ? String(rateToSync) : ''));

        const syncBuyerShipping = liveListing.buyer_shipping_cost != null && liveListing.buyer_shipping_cost > 0
          ? String(Number(liveListing.buyer_shipping_cost).toFixed(2))
          : (liveListing.is_free_shipping ? '0.00' : form.buyer_shipping_cost || '0.00');

        setForm(prev => ({
          ...prev,
          ebay_listing_id: listingIdToSync,
          current_list_price: it.current_list_price != null ? Number(it.current_list_price).toFixed(2) : prev.current_list_price,
          status: it.status || (res.is_sold ? 'Sold' : 'Listed'),
          platform: 'eBay',
          platform_fee_pct: it.platform_fee_pct != null ? String((it.platform_fee_pct * 100).toFixed(2)) : '13.25',
          platform_flat_fee: it.platform_flat_fee != null ? String(Number(it.platform_flat_fee).toFixed(2)) : '0.40',
          date_listed: it.date_listed || prev.date_listed || new Date().toISOString().split('T')[0],
          est_shipping_cost: it.est_shipping_cost != null ? String(Number(it.est_shipping_cost).toFixed(2)) : prev.est_shipping_cost,
          buyer_shipping_cost: syncBuyerShipping,
          ebay_promoted_rate: syncPromotedRate
        }));
        if (res.is_sold || res.sale) {
          const grossStr = res.sale?.gross_sale_price != null ? `$${Number(res.sale.gross_sale_price).toFixed(2)}` : `$${it.current_list_price || '--'}`;
          const netStr = res.sale?.net_proceeds != null ? `$${Number(res.sale.net_proceeds).toFixed(2)}` : '--';
          const profitStr = res.sale?.net_profit != null ? `${res.sale.net_profit >= 0 ? '+' : ''}$${Number(res.sale.net_profit).toFixed(2)}` : '--';
          setSuccess(`🎉 Item Sold on eBay! Auto-recorded Sale: ${grossStr} (Net: ${netStr}, Profit: ${profitStr})`);
        } else {
          setSuccess(`Synchronized with live eBay listing #${listingIdToSync} (Price: $${it.current_list_price || '--'}, Ad Rate: ${syncPromotedRate || '0'}%)`);
        }
        if (onUpdated) onUpdated(item.id, { ...it, status: it.status || (res.is_sold ? 'Sold' : 'Listed'), platform: 'eBay' }, { fromEbaySync: true, is_sold: res.is_sold, sale: res.sale });
      }
    } catch (e) {
      setError(e.message || 'Sync with eBay failed');
    } finally {
      setSyncingEbay(false);
    }
  };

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

      const soldAvg = soldVals.length > 0 ? (soldVals.reduce((a, b) => a + b, 0) / soldVals.length) : null;
      const activeAvg = activeVals.length > 0 ? (activeVals.reduce((a, b) => a + b, 0) / activeVals.length) : null;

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
          const target = soldVals.length > 0 ? (soldVals.reduce((a, b) => a + b, 0) / soldVals.length) : (activeVals.length > 0 ? (activeVals.reduce((a, b) => a + b, 0) / activeVals.length) : null);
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
        setForm(prev => ({ ...prev, current_list_price: String(rec) }));
        compsPatch.current_list_price = rec;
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

  // Auto-fetch analytics when navigating to the Performance tab
  useEffect(() => {
    if (activeTab !== 'performance' || !form.ebay_listing_id || !item?.id) return;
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
          comp_1: res.comp_1 != null ? roundPrice(res.comp_1) : prev.comp_1,
          comp_2: res.comp_2 != null ? roundPrice(res.comp_2) : prev.comp_2,
          comp_3: res.comp_3 != null ? roundPrice(res.comp_3) : prev.comp_3,
          comp_1_item: res.comp_1_item || null,
          comp_2_item: res.comp_2_item || null,
          comp_3_item: res.comp_3_item || null,
          active_comp_1: res.active_comp_1 != null ? roundPrice(res.active_comp_1) : prev.active_comp_1,
          active_comp_2: res.active_comp_2 != null ? roundPrice(res.active_comp_2) : prev.active_comp_2,
          active_comp_3: res.active_comp_3 != null ? roundPrice(res.active_comp_3) : prev.active_comp_3,
          active_comp_1_item: res.active_comp_1_item || null,
          active_comp_2_item: res.active_comp_2_item || null,
          active_comp_3_item: res.active_comp_3_item || null,
          sold_comps: res.sold_comps || [],
          active_comps: res.active_comps || [],
          query_used: res.query || q,
          recommended_list_price: roundPrice(res.recommended_list_price || res.live_avg || res.median || prev.recommended_list_price),
          fetchingLive: false,
          fetchMsg: {
            type: 'success',
            text: res.sold_count > 0
              ? `Found ${res.sold_count} sold comps & ${res.active_count} active listings on eBay! (Sold Avg: $${res.sold_avg || '0.00'})`
              : `Found ${res.active_count} live eBay market comps! (Market Avg: $${res.active_avg || '0.00'})`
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

  // Real-time fee engine calculation
  const liveFees = useMemo(() => {
    return computeFeeBreakdown({
      sellPrice: parseFloat(form.current_list_price) || 0,
      buyer_shipping_cost: parseFloat(form.buyer_shipping_cost) || 0,
      cogs: parseFloat(form.true_total_cost) || parseFloat(form.unit_price) || 0,
      platform_fee_pct: (parseFloat(form.platform_fee_pct) || DEFAULT_PLATFORM_FEE_PCT * 100) / 100,
      platform_flat_fee: parseFloat(form.platform_flat_fee) || DEFAULT_PLATFORM_FLAT_FEE,
      ebay_promoted_rate: parseFloat(form.ebay_promoted_rate) || 0,
      est_shipping_cost: parseFloat(form.est_shipping_cost) || 0,
      target_margin_pct: (parseFloat(form.target_margin_pct) || DEFAULT_TARGET_MARGIN_PCT * 100) / 100
    });
  }, [
    form.current_list_price,
    form.buyer_shipping_cost,
    form.true_total_cost,
    form.unit_price,
    form.platform_fee_pct,
    form.platform_flat_fee,
    form.ebay_promoted_rate,
    form.est_shipping_cost,
    form.target_margin_pct
  ]);

  // Form Submit Handler
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.item_name.trim()) {
      setError('Item title & description is required.');
      setActiveTab('details');
      return;
    }
    setSaving(true);
    setError('');
    setSuccess('');

    try {
      const payload = buildItemPayloadFromForm(form);
      let existingAttrs = {};
      if (item.attributes) {
        try {
          existingAttrs = typeof item.attributes === 'string'
            ? JSON.parse(item.attributes)
            : (item.attributes || {});
        } catch (_) {}
      }
      const attrOverrides = {};
      if (form.specs?.trim()) attrOverrides.specs = form.specs.trim();
      if (form.features?.trim()) attrOverrides.features = form.features.trim();
      if (form.condition_header?.trim()) attrOverrides.condition_header = form.condition_header.trim();
      if (form.condition_subheader?.trim()) attrOverrides.condition_subheader = form.condition_subheader.trim();
      if (form.compatibility?.trim()) attrOverrides.compatibility = form.compatibility.trim();
      if (Object.keys(attrOverrides).length > 0) {
        payload.attributes = { ...existingAttrs, ...attrOverrides };
      }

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
            comp_1: (compsDraft.comp_1 !== '' && compsDraft.comp_1 != null && !isNaN(Number(compsDraft.comp_1)) && Number(compsDraft.comp_1) > 0) ? Number(compsDraft.comp_1) : null,
            comp_2: (compsDraft.comp_2 !== '' && compsDraft.comp_2 != null && !isNaN(Number(compsDraft.comp_2)) && Number(compsDraft.comp_2) > 0) ? Number(compsDraft.comp_2) : null,
            comp_3: (compsDraft.comp_3 !== '' && compsDraft.comp_3 != null && !isNaN(Number(compsDraft.comp_3)) && Number(compsDraft.comp_3) > 0) ? Number(compsDraft.comp_3) : null,
            active_comp_1: (compsDraft.active_comp_1 !== '' && compsDraft.active_comp_1 != null && !isNaN(Number(compsDraft.active_comp_1)) && Number(compsDraft.active_comp_1) > 0) ? Number(compsDraft.active_comp_1) : null,
            active_comp_2: (compsDraft.active_comp_2 !== '' && compsDraft.active_comp_2 != null && !isNaN(Number(compsDraft.active_comp_2)) && Number(compsDraft.active_comp_2) > 0) ? Number(compsDraft.active_comp_2) : null,
            active_comp_3: (compsDraft.active_comp_3 !== '' && compsDraft.active_comp_3 != null && !isNaN(Number(compsDraft.active_comp_3)) && Number(compsDraft.active_comp_3) > 0) ? Number(compsDraft.active_comp_3) : null,
            recommended_list_price: (compsDraft.recommended_list_price !== '' && compsDraft.recommended_list_price != null && !isNaN(Number(compsDraft.recommended_list_price)) && Number(compsDraft.recommended_list_price) > 0) ? Number(compsDraft.recommended_list_price) : null,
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

      // Snapshot new state as clean initial state
      setInitialForm(form);

      setTimeout(() => {
        onClose();
      }, 700);
    } catch (err) {
      setError(err.message || 'Failed to update item.');
    } finally {
      setSaving(false);
    }
  };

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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-1.5 sm:p-3 lg:p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={handleClose}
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
          onOpenCopyModal={onOpenCopyModal ? handleOpenCopyModal : undefined}
          onClose={handleClose}
        />

        {/* Tab Navigation Strip */}
        <EditTabNav
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          form={form}
        />

        {/* Scrollable Form Body */}
        <form
          id="edit-item-form"
          onSubmit={handleSubmit}
          className="p-3.5 sm:p-6 overflow-y-auto flex-1 space-y-4 scrollbar-thin scrollbar-thumb-slate-800"
        >
          {(activeTab === 'financial' || activeTab === 'listing_pricing') && (
            <EditTabFinancials
              form={form}
              updateField={updateField}
              item={item}
              liveFees={liveFees}
              compsDraft={compsDraft}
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
            />
          )}

          {activeTab === 'details' && (
            <EditTabDetails
              form={form}
              updateField={updateField}
              onApplyFields={(patch) => setForm(prev => ({ ...prev, ...patch }))}
              allCategories={allCategories}
              item={item}
              onSwitchTab={setActiveTab}
            />
          )}

          {activeTab === 'comps' && (
            <EditTabComps
              form={form}
              compsDraft={compsDraft}
              updateCompDraft={updateCompDraft}
              handleFetchLiveComps={handleFetchLiveComps}
              handleSaveComps={handleSaveComps}
              handleLookupEbayItem={handleLookupEbayItem}
              minSellPrice={item.min_sell_price}
            />
          )}

          {activeTab === 'performance' && (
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
          )}

          {activeTab === 'vinescout' && (
            <EditTabVineScout
              form={form}
              updateField={updateField}
              item={item}
            />
          )}
        </form>

        {/* Sticky Footer */}
        <EditModalFooter
          isDirty={isDirty}
          saving={saving}
          saveSuccess={saveSuccess}
          error={error}
          success={success}
          onClose={handleClose}
          onOpenCopyModal={onOpenCopyModal ? handleOpenCopyModal : undefined}
        />
      </div>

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
