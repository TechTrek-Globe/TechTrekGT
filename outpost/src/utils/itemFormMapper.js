/**
 * Unified Item Form Serialization, Shallow Dirty-Checking & Extraction Apply Helper.
 * Shared across EditItemModal, EditTabDetails, and ListingCopyModal.
 */
import { round2, roundToDecimals, formatCurrencyInput, formatDecimalInput } from './formulaPreview.js';
import { resolveDisplayedListingStatus, roundTargetNet } from './ebayEnrichment.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  DEFAULT_EST_SHIPPING_COST,
  enforceMinShippingCost
} from '../../functions/utils/constants.js';
import {
  resolveItemType,
  normalizeConditionLabel,
  getSmartShippingDefault
} from './itemCategories.js';
import {
  normalizeExtractedItemPayload,
  deriveCertVerificationUrl
} from '../../functions/utils/extractionNormalizer.js';
import { cleanBrandValue } from './ebayTemplate.js';
import {
  evaluateExtractionConflicts,
  sanitizeSpecsWithCanonical,
  canonicalizeSpecsSingleValue,
  buildAiApplyAuditSummary,
  cleanDimensionValue,
  isContainerClaim,
  hasContainerPhotoEvidence,
  deriveSignatureLocationFromItemType,
  isNearMissOcr,
  isCertVerificationEligible,
  formatChildCertsForIncluded,
  containsUnsupportedSealedClaim,
  stripSealedClaims,
  stripUnverifiedCertAndTrackingTokens,
  stripVerificationClaims,
  AUTH_IMMUTABLE_FIELDS,
  SIGNED_MEDIUM_LOCKED_FIELDS,
  validateSignatureLocationForCategory,
  detectUnsupportedContainerOrPropClaims
} from './aiGuardrails.js';
import { mergeAspectsIntoSpecs as defaultMergeAspectsIntoSpecs } from './ebayEnrichment.js';
import { dedupeAspectMapKeys } from './ebayAspectsForm.js';

export const EMPTY_FORM = {
  item_name: '',
  ebay_title: '',
  ebay_subtitle: '',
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
  est_shipping_cost: DEFAULT_EST_SHIPPING_COST.toFixed(2),
  buyer_shipping_cost: '0.00',
  // Pricing
  current_list_price: '',
  buy_it_now_price: '',
  original_list_price: '',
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
  image_url: '',
  image_urls: [],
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
  // Canonical color across memorabilia & retail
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
  ebay_description: '',
  ai_middle_section: '',
  category_id: '',
  category_path: '',
  ebay_aspects: null,
  ebay_aspects_required: null,
  ebay_aspects_cleared: null,
  condition_descriptors: null,
  condition_descriptor_required_ids: null,
  shipping_policy: 'Ships securely in bubble mailer / box with tracking within 1 business day.',
  return_policy: '30-Day Returns accepted if item is in original unaltered condition.',
  channel_meta: null,
  // VineScout / Amazon Vine Link
  is_vinescout: false,
  asin: '',
  order_id: '',
  etv: '',
  tax_cost: ''
};

export function buildFormFromItem(item = {}) {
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

  const rawImageUrls = Array.isArray(item.image_urls)
    ? item.image_urls.filter(Boolean)
    : (Array.isArray(parsedAttrs.image_urls) ? parsedAttrs.image_urls.filter(Boolean) : []);

  return {
    item_name: item.item_name || '',
    ebay_title: item.ebay_title || parsedAttrs.ebay_title || '',
    ebay_subtitle: item.ebay_subtitle || parsedAttrs.ebay_subtitle || '',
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

    unit_price: formatCurrencyInput(item.unit_price),
    true_total_cost: formatCurrencyInput(item.true_total_cost),

    status: item.status || 'Available',
    listing_format: item.listing_format || 'Fixed Price',
    listing_status: resolveDisplayedListingStatus(item),
    platform: item.platform || 'eBay',
    platform_fee_pct: item.platform_fee_pct != null
      ? formatDecimalInput(Number(item.platform_fee_pct) * 100, 2)
      : formatDecimalInput(DEFAULT_PLATFORM_FEE_PCT * 100, 2),
    platform_flat_fee: item.platform_flat_fee != null
      ? formatCurrencyInput(item.platform_flat_fee)
      : DEFAULT_PLATFORM_FLAT_FEE.toFixed(2),
    est_shipping_cost: enforceMinShippingCost(
      item.est_shipping_cost,
      getSmartShippingDefault(
        item.item_type || resolveItemType(item.category, item.item_name, Boolean(item.is_vinescout)),
        item.category,
        item.framing_status
      ).est_shipping_cost
    ).toFixed(2),
    buyer_shipping_cost: item.buyer_shipping_cost != null
      ? formatCurrencyInput(item.buyer_shipping_cost)
      : (item.shipping_charged != null ? formatCurrencyInput(item.shipping_charged) : '0.00'),

    current_list_price: formatCurrencyInput(item.current_list_price),
    buy_it_now_price: formatCurrencyInput(item.buy_it_now_price),
    original_list_price: formatCurrencyInput(item.original_list_price),
    floor_price: formatCurrencyInput(item.floor_price),
    actual_sell_price: formatCurrencyInput(item.actual_sell_price),
    target_margin_pct: item.target_margin_pct != null
      ? formatDecimalInput(Number(item.target_margin_pct) * 100, 2)
      : formatDecimalInput(DEFAULT_TARGET_MARGIN_PCT * 100, 2),
    ebay_promoted_rate: (item.ebay_promoted_rate != null && Number(item.ebay_promoted_rate) > 0)
      ? formatDecimalInput(item.ebay_promoted_rate, 2)
      : (item.boost_pct != null && Number(item.boost_pct) > 0 ? formatDecimalInput(Number(item.boost_pct) * 100, 2) : ''),

    purchase_date: item.purchase_date || item.date_acquired || '',
    date_acquired: item.date_acquired || item.purchase_date || '',
    date_listed: item.date_listed || '',
    date_sold: item.date_sold || '',

    authenticator: (item.authenticator || parsedAttrs.authenticator) ? String(item.authenticator || parsedAttrs.authenticator).replace(/#.*$/, '').trim() : '',
    cert_number: item.cert_number || parsedAttrs.cert_number || '',
    cert_verification_url: item.cert_verification_url || parsedAttrs.cert_verification_url || '',
    cert_verified: Boolean(item.cert_verified || (item.attributes && (typeof item.attributes === 'string' ? item.attributes.includes('"cert_verified":true') : item.attributes?.cert_verified))),
    ebay_listing_id: item.ebay_listing_id || '',
    image_url: item.image_url || parsedAttrs.image_url || rawImageUrls[0] || '',
    image_urls: rawImageUrls,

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
    target_net: item.target_net != null ? String(roundTargetNet(item.target_net)) : (parsedAttrs.target_net != null ? String(roundTargetNet(parsedAttrs.target_net)) : ''),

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
    ebay_description: item.ebay_description || parsedAttrs.ebay_description || '',
    ai_middle_section: parsedAttrs.ai_middle_section || '',
    category_id: String(item.category_id || parsedAttrs.category_id || ''),
    category_path: String(item.category_path || parsedAttrs.category_path || ''),
    ebay_aspects: (parsedAttrs.ebay_aspects && typeof parsedAttrs.ebay_aspects === 'object' && !Array.isArray(parsedAttrs.ebay_aspects))
      ? (() => {
          const deduped = dedupeAspectMapKeys(parsedAttrs.ebay_aspects);
          return Object.keys(deduped).length > 0 ? deduped : null;
        })()
      : null,
    ebay_aspects_required: Array.isArray(parsedAttrs.ebay_aspects_required)
      ? parsedAttrs.ebay_aspects_required
      : null,
    ebay_aspects_cleared: Array.isArray(parsedAttrs.ebay_aspects_cleared)
      ? parsedAttrs.ebay_aspects_cleared
      : null,
    condition_descriptors: (parsedAttrs.condition_descriptors && typeof parsedAttrs.condition_descriptors === 'object')
      ? parsedAttrs.condition_descriptors
      : null,
    condition_descriptor_required_ids: Array.isArray(parsedAttrs.condition_descriptor_required_ids)
      ? parsedAttrs.condition_descriptor_required_ids
      : null,
    shipping_policy: parsedAttrs.shipping_policy || 'Ships securely in bubble mailer / box with tracking within 1 business day.',
    return_policy: parsedAttrs.return_policy || '30-Day Returns accepted if item is in original unaltered condition.',
    channel_meta: (parsedAttrs.channel_meta && typeof parsedAttrs.channel_meta === 'object')
      ? parsedAttrs.channel_meta
      : null,

    // VineScout / Amazon Vine
    is_vinescout: (parsedAttrs.is_vinescout === false && !Number(item.is_vinescout) && !item.is_amazon && !(item.invoice_ref && item.invoice_ref.startsWith('AMAZON-')))
      ? false
      : Boolean(item.is_vinescout || item.is_amazon || (item.invoice_ref && item.invoice_ref.startsWith('AMAZON-')) || item.asin),
    asin: item.asin || '',
    order_id: item.order_id || '',
    etv: formatCurrencyInput(item.etv),
    tax_cost: formatCurrencyInput(item.tax_cost),

    // Phase 2: item_type, add-on costs & package dimensions
    item_type: item.item_type || '',
    addon_cost: round2(Number(item.addon_cost) || 0),
    upc: item.upc || parsedAttrs.upc || '',
    weight_oz: formatDecimalInput(item.weight_oz ?? parsedAttrs.weight_oz, 2),
    pkg_length_in: formatDecimalInput(item.pkg_length_in ?? parsedAttrs.pkg_length_in, 2),
    pkg_width_in: formatDecimalInput(item.pkg_width_in ?? parsedAttrs.pkg_width_in, 2),
    pkg_height_in: formatDecimalInput(item.pkg_height_in ?? parsedAttrs.pkg_height_in, 2),
    addon_auth_cost: formatCurrencyInput(item.addon_auth_cost ?? parsedAttrs.addon_auth_cost),
    addon_framing_cost: formatCurrencyInput(item.addon_framing_cost ?? parsedAttrs.addon_framing_cost),
    addon_case_cost: formatCurrencyInput(item.addon_case_cost ?? parsedAttrs.addon_case_cost),
    addon_notes: item.addon_notes || parsedAttrs.addon_notes || ''
  };
}

export function buildItemPayloadFromForm(form) {
  return {
    item_name: String(form.item_name || '').trim(),
    ebay_title: form.ebay_title !== undefined ? (String(form.ebay_title || '').trim() || null) : undefined,
    ebay_subtitle: form.ebay_subtitle !== undefined ? (String(form.ebay_subtitle || '').trim() || null) : undefined,
    sku: form.sku?.trim() || null,
    category: form.category || null,
    item_subtype: form.item_subtype?.trim() || null,
    sport_genre: form.sport_genre?.trim() || null,
    athlete_person: form.athlete_person?.trim() || null,
    quantity: parseInt(form.quantity, 10) || 1,
    best_listing_window: form.best_listing_window?.trim() || null,
    notes: form.notes?.trim() || null,

    // Condition, Prep, Framing & Sourcing
    item_condition: form.item_condition?.trim() ? normalizeConditionLabel(form.item_condition.trim()) : null,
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
    platform_fee_pct: form.platform_fee_pct !== '' ? roundToDecimals(parseFloat(form.platform_fee_pct) / 100, 4) : DEFAULT_PLATFORM_FEE_PCT,
    platform_flat_fee: form.platform_flat_fee !== '' ? round2(form.platform_flat_fee) : DEFAULT_PLATFORM_FLAT_FEE,
    est_shipping_cost: round2(enforceMinShippingCost(
      form.est_shipping_cost,
      getSmartShippingDefault(
        form.item_type || resolveItemType(form.category, form.item_name, Boolean(form.is_vinescout)),
        form.category,
        form.framing_status
      ).est_shipping_cost
    )),
    buyer_shipping_cost: form.buyer_shipping_cost !== '' ? round2(form.buyer_shipping_cost) : 0,

    current_list_price: form.current_list_price !== '' ? round2(form.current_list_price) : null,
    buy_it_now_price: form.buy_it_now_price !== '' ? round2(form.buy_it_now_price) : null,
    floor_price: form.floor_price !== '' ? round2(form.floor_price) : null,
    actual_sell_price: form.actual_sell_price !== '' ? round2(form.actual_sell_price) : null,
    target_margin_pct: form.target_margin_pct !== '' ? roundToDecimals(parseFloat(form.target_margin_pct) / 100, 4) : DEFAULT_TARGET_MARGIN_PCT,

    ebay_promoted_rate: form.ebay_promoted_rate !== '' ? round2(form.ebay_promoted_rate) : null,
    boost_pct: form.ebay_promoted_rate !== '' ? roundToDecimals(parseFloat(form.ebay_promoted_rate) / 100, 4) : 0,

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
    target_net: (form.target_net !== '' && form.target_net != null && !isNaN(Number(form.target_net))) ? roundTargetNet(form.target_net) : null,

    // Category-specific memorabilia & product attributes
    color: form.color?.trim() || null,
    ink_color: form.ink_color?.trim() || null,
    signed_surface: form.signed_surface?.trim() || null,
    signature_location: form.signature_location?.trim() || null,
    dimensions: cleanDimensionValue(form.dimensions) || null,
    frame_dimensions: cleanDimensionValue(form.frame_dimensions) || null,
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
    etv: form.etv !== '' && form.etv != null ? round2(form.etv) : null,
    tax_cost: form.tax_cost !== '' && form.tax_cost != null ? round2(form.tax_cost) : null,

    // Phase 2: item_type, add-on costs & package dimensions
    item_type: form.item_type || undefined,
    upc: form.upc?.trim() || null,
    weight_oz: form.weight_oz !== '' && form.weight_oz != null ? round2(form.weight_oz) : null,
    pkg_length_in: form.pkg_length_in !== '' && form.pkg_length_in != null ? round2(form.pkg_length_in) : null,
    pkg_width_in: form.pkg_width_in !== '' && form.pkg_width_in != null ? round2(form.pkg_width_in) : null,
    pkg_height_in: form.pkg_height_in !== '' && form.pkg_height_in != null ? round2(form.pkg_height_in) : null,
    addon_auth_cost: form.addon_auth_cost !== '' && form.addon_auth_cost != null ? round2(form.addon_auth_cost) : null,
    addon_framing_cost: form.addon_framing_cost !== '' && form.addon_framing_cost != null ? round2(form.addon_framing_cost) : null,
    addon_case_cost: form.addon_case_cost !== '' && form.addon_case_cost != null ? round2(form.addon_case_cost) : null,
    addon_notes: form.addon_notes?.trim() || null,

    // Listing copy specs/features/compatibility (explicit null allows clearing)
    specs: form.specs?.trim() || null,
    features: form.features?.trim() || null,
    condition_header: form.condition_header?.trim() || null,
    condition_subheader: form.condition_subheader?.trim() || null,
    compatibility: form.compatibility?.trim() || null,
    ebay_description: form.ebay_description?.trim() || undefined,
    ai_middle_section: form.ai_middle_section?.trim() || null,
    category_id: form.category_id?.trim() || null,
    category_path: form.category_path?.trim() || null,
    ebay_aspects: form.ebay_aspects && typeof form.ebay_aspects === 'object' && !Array.isArray(form.ebay_aspects)
      ? (() => {
          const deduped = dedupeAspectMapKeys(form.ebay_aspects);
          return Object.keys(deduped).length > 0 ? deduped : null;
        })()
      : undefined,
    ebay_aspects_required: Array.isArray(form.ebay_aspects_required) ? form.ebay_aspects_required : undefined,
    ebay_aspects_cleared: Array.isArray(form.ebay_aspects_cleared) && form.ebay_aspects_cleared.length > 0
      ? form.ebay_aspects_cleared
      : null,
    condition_descriptors: form.condition_descriptors && typeof form.condition_descriptors === 'object'
      ? form.condition_descriptors
      : undefined,
    condition_descriptor_required_ids: Array.isArray(form.condition_descriptor_required_ids)
      ? form.condition_descriptor_required_ids
      : undefined,
    shipping_policy: form.shipping_policy?.trim() || null,
    return_policy: form.return_policy?.trim() || null,
    channel_meta: form.channel_meta && typeof form.channel_meta === 'object' && Object.keys(form.channel_meta).length > 0
      ? form.channel_meta
      : null
  };
}

function normalizeForDirtyCheck(val) {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'boolean') return val;
  if (typeof val === 'object') {
    try {
      const sortObj = (v) => {
        if (Array.isArray(v)) return v.map(sortObj);
        if (v && typeof v === 'object') {
          const out = {};
          for (const k of Object.keys(v).sort()) {
            if (v[k] !== undefined && v[k] !== null && v[k] !== '') out[k] = sortObj(v[k]);
          }
          return out;
        }
        return v;
      };
      return JSON.stringify(sortObj(val));
    } catch (_) {
      return String(val);
    }
  }
  return String(val);
}

/**
 * Shallow field-by-field dirty check normalizing null, undefined, and '' identically
 * so untouched forms never false-trigger unsaved changes.
 */
export function isItemFormDirty(form, initialForm) {
  if (form === initialForm) return false;
  if (!form || !initialForm) return Boolean(form || initialForm);

  const keys = new Set([...Object.keys(form), ...Object.keys(initialForm)]);
  for (const key of keys) {
    const a = form[key];
    const b = initialForm[key];

    if (Array.isArray(a) || Array.isArray(b)) {
      const arrA = Array.isArray(a) ? a.filter(Boolean) : [];
      const arrB = Array.isArray(b) ? b.filter(Boolean) : [];
      if (arrA.length !== arrB.length) return true;
      for (let i = 0; i < arrA.length; i++) {
        if (normalizeForDirtyCheck(arrA[i]) !== normalizeForDirtyCheck(arrB[i])) {
          return true;
        }
      }
      continue;
    }

    if (normalizeForDirtyCheck(a) !== normalizeForDirtyCheck(b)) {
      return true;
    }
  }
  return false;
}

/**
 * Advances initialForm baseline for background read-hydration fields (e.g.
 * category_path, taxonomy required aspect names, aspect prefill) ONLY when
 * the user has not already dirtied that key. Keeps opening a clean record
 * pristine without masking real user edits.
 */
export function applyHydrationToBaseline(currentForm, initialForm, patch) {
  if (!patch || typeof patch !== 'object') return initialForm;
  if (!initialForm || typeof initialForm !== 'object') return initialForm;
  const cur = currentForm && typeof currentForm === 'object' ? currentForm : {};
  let nextInit = null;
  for (const [key, val] of Object.entries(patch)) {
    const a = cur[key];
    const b = initialForm[key];
    const wasClean = (Array.isArray(a) || Array.isArray(b))
      ? JSON.stringify((Array.isArray(a) ? a.filter(Boolean) : []).map(normalizeForDirtyCheck)) ===
        JSON.stringify((Array.isArray(b) ? b.filter(Boolean) : []).map(normalizeForDirtyCheck))
      : normalizeForDirtyCheck(a) === normalizeForDirtyCheck(b);
    if (wasClean) {
      if (!nextInit) nextInit = { ...initialForm };
      nextInit[key] = val;
    }
  }
  return nextInit || initialForm;
}

/**
 * Computes a safe, guardrail-enforced form patch from a normalized
 * Photo Vision / Pristine extraction payload. Never pollutes private `notes`.
 *
 * Precedence rules (AI-004):
 * - Verified cert_number (when cert_verified is true) can never be overwritten by AI.
 * - Near-miss OCR values (edit distance 1-2, O/0, Q/0, I/1) are blocked on strict fields.
 * - Low-confidence fields fill nothing (suggestion only).
 * - cert_number cannot be filled when authPhotoInspected === false.
 * - Placeholder Brand values are never applied.
 * - Non-blank fields require explicit overwrite AND (when allowedOverrideFields is provided)
 *   per-field inclusion in allowedOverrideFields.
 * - specs free-text is sanitized against canonical record fields.
 *
 * @param {object} form
 * @param {object} rawExtracted
 * @param {{
 *   overwrite?: boolean,
 *   mergeAspectsIntoSpecs?: Function,
 *   allowedOverrideFields?: string[] | Set<string> | null,
 *   authPhotoInspected?: boolean,
 *   fieldConfidence?: object,
 *   certVerified?: boolean,
 *   modelOutputHash?: string,
 *   coverage?: object
 * }} [opts]
 * @returns {{ patch: object, appliedKeys: string[], conflictsBlocked: Array, specsNotices: string[], auditSummary: object }}
 */
export function applyExtractionToForm(form = {}, rawExtracted = null, opts = {}) {
  if (!rawExtracted) {
    return {
      patch: {},
      appliedKeys: [],
      conflictsBlocked: [],
      quarantinedFields: [],
      specsNotices: [],
      unmeasuredFields: [],
      auditSummary: null
    };
  }
  const {
    overwrite = false,
    mergeAspectsIntoSpecs = defaultMergeAspectsIntoSpecs,
    allowedOverrideFields = null,
    authPhotoInspected = rawExtracted?.coverage?.auth_photo_inspected ?? (rawExtracted?.cert_fill_blocked ? false : true),
    fieldConfidence = rawExtracted?.field_confidence || {},
    certVerified = Boolean(form.cert_verified),
    modelOutputHash = rawExtracted?.model_output_hash || '',
    coverage = rawExtracted?.coverage || null
  } = opts;
  const photoEvidence = rawExtracted?.photo_evidence || {};
  const inspectedPhotoTypes = coverage?.inspected_photo_types || [];
  const extracted = normalizeExtractedItemPayload(rawExtracted);
  extracted.brand = cleanBrandValue(extracted.brand);

  const quarantinedFields = [];
  const addQuarantine = (field, proposedValue, recordValue, reasonCode, message, evidence = null) => {
    if (quarantinedFields.some(q => q.field === field && q.reason_code === reasonCode)) return;
    quarantinedFields.push({
      field,
      proposed_value: proposedValue,
      record_value: recordValue,
      reason_code: reasonCode,
      severity: 'warning',
      message,
      evidence,
      requires_manual_review: true
    });
  };

  // Issue 4: Child certs route strictly into included_in_sale, never primary cert_number
  const childCertText = formatChildCertsForIncluded(
    rawExtracted?.child_certs || extracted.child_certs || [],
    form.cert_number || extracted.cert_number || ''
  );
  if (childCertText && !String(extracted.included_in_sale || '').toLowerCase().includes(childCertText.toLowerCase())) {
    extracted.included_in_sale = [extracted.included_in_sale, childCertText].filter(Boolean).join('; ');
  }

  // Issue 3: Detect signer name OCR near-miss & cert/auth verification eligibility
  const recAthlete = String(form.athlete_person || '').trim();
  const extAthlete = String(extracted.athlete_person || extracted.athlete || '').trim();
  const nameOcrCheck = (recAthlete && extAthlete) ? isNearMissOcr(recAthlete, extAthlete, 'athlete_person') : { nearMiss: false };
  const certEligible = isCertVerificationEligible({
    record: form,
    coverage: coverage || { auth_photo_inspected: authPhotoInspected },
    extractedCert: extracted.cert_number
  });
  const allowedCertList = [form.cert_number].filter(Boolean);
  if (nameOcrCheck.nearMiss) {
    addQuarantine(
      'athlete_person',
      extAthlete,
      recAthlete,
      'NAME_OCR_MISMATCH',
      nameOcrCheck.reason || `Signer name OCR mismatch ("${extAthlete}" vs "${recAthlete}").`,
      photoEvidence?.athlete_person || photoEvidence?.athlete || null
    );
  }
  if (extracted.cert_number && !authPhotoInspected) {
    addQuarantine(
      'cert_number',
      extracted.cert_number,
      String(form.cert_number || ''),
      'AUTH_PHOTO_UNINSPECTED',
      'Auth sticker/COA photo was not inspected; cert fields withheld.',
      photoEvidence?.cert_number || null
    );
  }

  // Issue 5: Sealed claim gating on New condition + unbroken packaging evidence
  const sealedCtx = {
    item: form,
    attrs: form,
    photoEvidence,
    inspectedPhotoTypes,
    condition: form.item_condition || extracted.item_condition || extracted.condition || ''
  };
  for (const sealedField of ['condition_header', 'condition_subheader', 'condition_notes', 'title', 'description']) {
    const val = String(extracted[sealedField] || '');
    if (val && containsUnsupportedSealedClaim(val, sealedCtx)) {
      addQuarantine(
        sealedField,
        val,
        String(form[sealedField] || ''),
        'SEALED_CLAIM_WITHOUT_EVIDENCE',
        `Removed unsupported sealed claim on ${sealedField} (requires New condition and unbroken packaging evidence).`
      );
      extracted[sealedField] = stripSealedClaims(val);
    }
  }

  // Issue 3: Strip unverified cert-like tokens and verification claims from free text
  if (!certEligible) {
    for (const txtField of ['condition_header', 'condition_subheader', 'condition_notes', 'description', 'title']) {
      if (extracted[txtField]) {
        extracted[txtField] = stripVerificationClaims(
          stripUnverifiedCertAndTrackingTokens(String(extracted[txtField]), allowedCertList)
        );
      }
    }
  } else {
    for (const txtField of ['condition_subheader', 'condition_notes', 'description']) {
      if (extracted[txtField]) {
        extracted[txtField] = stripUnverifiedCertAndTrackingTokens(String(extracted[txtField]), allowedCertList);
      }
    }
  }

  // Issue 8: Quarantine unsupported container/prop/framing/pair claims (bat stand on ball, Jewel Case, ready to hang, Pair)
  const propCtx = {
    item: form,
    attrs: form,
    photoEvidence,
    inspectedPhotoTypes
  };
  for (const propField of ['title', 'description', 'condition_notes', 'condition_subheader', 'included_in_sale', 'media_format']) {
    const val = String(extracted[propField] || '');
    if (!val) continue;
    const propCheck = detectUnsupportedContainerOrPropClaims(val, propCtx);
    if (!propCheck.ok) {
      for (const v of propCheck.violations) {
        addQuarantine(propField, val, String(form[propField] || ''), v.code, v.message);
      }
      extracted[propField] = propField === 'media_format' ? '' : propCheck.cleanedText;
    }
  }

  // Issue 10: Preserve raw signature location to check category mismatch before normalization strips it
  const rawProposedSigLoc = String(rawExtracted?.signature_location || rawExtracted?.signed_surface || '').trim();
  const sigCatCheck = validateSignatureLocationForCategory(rawProposedSigLoc, {
    itemType: form.item_type || extracted.item_type || '',
    category: form.category || extracted.category || '',
    itemSubtype: form.item_subtype || extracted.item_subtype || ''
  });
  if (!sigCatCheck.ok) {
    addQuarantine('signature_location', rawProposedSigLoc, String(form.signature_location || ''), sigCatCheck.code, sigCatCheck.message);
    extracted.signature_location = '';
    extracted.signed_surface = '';
  }

  const sigCtx = {
    specs: extracted.specs || form.specs,
    item_subtype: extracted.item_subtype || form.item_subtype,
    category: extracted.category || form.category,
    title: extracted.title || form.item_name,
    media_format: extracted.media_format || form.media_format
  };
  extracted.signature_location = deriveSignatureLocationFromItemType(extracted.signature_location, sigCtx);
  extracted.signed_surface = deriveSignatureLocationFromItemType(extracted.signed_surface, sigCtx);

  const overrideSet = allowedOverrideFields
    ? new Set(Array.from(allowedOverrideFields))
    : null;

  const evaluation = evaluateExtractionConflicts({
    record: { ...form, cert_verified: certVerified },
    extracted: {
      ...extracted,
      dimensions: rawExtracted?.dimensions ?? extracted.dimensions,
      frame_dimensions: rawExtracted?.frame_dimensions ?? extracted.frame_dimensions
    },
    fieldConfidence,
    authPhotoInspected,
    certVerified,
    photoEvidence,
    inspectedPhotoTypes
  });

  const conflictsBlocked = [];
  const overriddenFields = [];
  const blockedFieldSet = new Set(evaluation.blockedFields.map(b => b.field));
  const lowConfFieldSet = new Set(evaluation.lowConfidence.map(l => l.field));

  for (const b of evaluation.blockedFields) {
    conflictsBlocked.push(b);
  }
  for (const l of evaluation.lowConfidence) {
    conflictsBlocked.push(l);
  }

  const patch = {};
  const immutableAuthSet = new Set(AUTH_IMMUTABLE_FIELDS);
  const lockedMediumSet = new Set(SIGNED_MEDIUM_LOCKED_FIELDS);
  const certConflictOrBlocked = blockedFieldSet.has('cert_number') ||
    !certEligible ||
    Boolean(nameOcrCheck.nearMiss) ||
    evaluation.conflicts.some(c => c.field === 'cert_number');
  if (nameOcrCheck.nearMiss) {
    blockedFieldSet.add('athlete_person');
    blockedFieldSet.add('cert_number');
    blockedFieldSet.add('cert_verification_url');
  }
  if (!authPhotoInspected) {
    blockedFieldSet.add('cert_number');
    blockedFieldSet.add('cert_verification_url');
  }
  const setText = (formKey, nextVal) => {
    let cleanNext = String(nextVal || '').trim();
    if (formKey === 'brand') cleanNext = cleanBrandValue(cleanNext);
    if (formKey === 'dimensions' || formKey === 'frame_dimensions') {
      cleanNext = cleanDimensionValue(cleanNext);
    }
    if (!cleanNext) return;
    if (formKey === 'media_format' && isContainerClaim(cleanNext)) {
      if (!hasContainerPhotoEvidence(cleanNext, photoEvidence, inspectedPhotoTypes)) {
        return;
      }
    }
    if (blockedFieldSet.has(formKey) || lowConfFieldSet.has(formKey)) {
      const blk = evaluation.blockedFields.find(b => b.field === formKey);
      if (blk) {
        addQuarantine(formKey, cleanNext, String(form[formKey] || ''), blk.status.toUpperCase(), blk.reason, blk.evidence);
      }
      return;
    }
    const cur = String(form[formKey] || '').trim();
    if (!cur) {
      patch[formKey] = cleanNext;
      return;
    }
    if (cur.toLowerCase() === cleanNext.toLowerCase()) return;
    // Issue 4: authenticator and auth_type are immutable in Fill Blank / AI extraction paths
    if (immutableAuthSet.has(formKey)) {
      addQuarantine(
        formKey,
        cleanNext,
        cur,
        'AUTH_IMMUTABLE_BY_AI',
        `${formKey} is immutable in Fill Blank/AI extraction ("${cur}" retained; proposed "${cleanNext}" quarantined).`
      );
      const authConflict = evaluation.conflicts.find(c => c.field === formKey) || {
        field: formKey,
        status: 'blocked_immutable',
        record_value: cur,
        ai_value: cleanNext,
        can_override: false,
        can_fill_blank: false,
        reason: `${formKey} is immutable in Fill Blank/AI extraction.`
      };
      if (!conflictsBlocked.some(c => c.field === formKey)) {
        conflictsBlocked.push(authConflict);
      }
      return;
    }
    // Issue 10: signed medium/location fields are record/photo locked against AI drift
    if (lockedMediumSet.has(formKey)) {
      addQuarantine(
        formKey,
        cleanNext,
        cur,
        'SIGNED_MEDIUM_LOCKED',
        `${formKey} is locked to record/photo evidence ("${cur}" retained; proposed "${cleanNext}" quarantined).`
      );
      const medConflict = evaluation.conflicts.find(c => c.field === formKey) || {
        field: formKey,
        status: 'blocked_immutable',
        record_value: cur,
        ai_value: cleanNext,
        can_override: false,
        can_fill_blank: false,
        reason: `${formKey} is locked to record/photo evidence.`
      };
      if (!conflictsBlocked.some(c => c.field === formKey)) {
        conflictsBlocked.push(medConflict);
      }
      return;
    }
    const allowedOverride = overwrite && (!overrideSet || overrideSet.has(formKey));
    if (allowedOverride) {
      patch[formKey] = cleanNext;
      overriddenFields.push(formKey);
    } else {
      const existingConflict = evaluation.conflicts.find(c => c.field === formKey);
      if (existingConflict) {
        if (!conflictsBlocked.some(c => c.field === formKey)) {
          conflictsBlocked.push(existingConflict);
        }
        addQuarantine(formKey, cleanNext, cur, 'FIELD_CONFLICT', existingConflict.reason, existingConflict.evidence);
      }
    }
  };

  setText('item_name', extracted.title);
  setText('category', extracted.category || extracted.product_type);
  setText('item_subtype', extracted.item_subtype);
  setText('sport_genre', extracted.sport_genre);
  setText('athlete_person', extracted.athlete_person || extracted.athlete);
  setText('team_or_band', extracted.team_or_band);
  setText('inscription', extracted.inscription);
  setText('authenticator', extracted.authenticator);
  setText('auth_type', extracted.auth_type);
  setText('cert_number', extracted.cert_number);
  setText('brand', extracted.brand);
  setText('model', extracted.model);
  setText('upc', extracted.upc);
  setText('color', extracted.color);
  setText('colorway', extracted.colorway);
  setText('jersey_style', extracted.jersey_style);
  setText('jersey_number', extracted.jersey_number);
  setText('size', extracted.size);
  setText('dimensions', extracted.dimensions);
  setText('equipment_model', extracted.equipment_model);
  setText('ink_color', extracted.ink_color);
  setText('signature_location', extracted.signature_location);
  setText('signed_surface', extracted.signed_surface);
  setText('guitar_type', extracted.guitar_type);
  setText('instrument_finish', extracted.instrument_finish);
  setText('media_format', extracted.media_format);
  setText('album_title', extracted.album_title);
  setText('photo_finish', extracted.photo_finish);
  setText('framing_status', extracted.framing_status);
  setText('frame_dimensions', extracted.frame_dimensions);
  setText('card_year', extracted.card_year);
  setText('card_set', extracted.card_set);
  setText('card_number', extracted.card_number);
  setText('parallel_serial', extracted.parallel_serial);
  setText('card_grade', extracted.card_grade);
  setText('auto_grade', extracted.auto_grade);
  setText('item_condition', extracted.item_condition || extracted.condition);
  setText('condition_header', extracted.condition_header);
  setText('condition_subheader', extracted.condition_subheader);
  setText('condition_notes', extracted.condition_notes || extracted.condition_subheader);
  setText('included_in_sale', extracted.included_in_sale);
  setText('compatibility', extracted.compatibility);
  setText('source_vendor', extracted.source_vendor);
  setText('source_lot_ref', extracted.source_lot_ref);
  setText('best_listing_window', extracted.best_listing_window);
  setText('image_url', extracted.image_url);

  // Auto-derive cert_verification_url strictly from the winning canonical cert/auth (never when conflicted/unverified)
  const effectiveAuth = patch.authenticator || form.authenticator || '';
  const effectiveCert = patch.cert_number || form.cert_number || '';
  const derivedCertUrl = deriveCertVerificationUrl(effectiveAuth, effectiveCert);
  if (derivedCertUrl && !certConflictOrBlocked && !String(form.cert_verification_url || '').trim()) {
    setText('cert_verification_url', derivedCertUrl);
  }

  // Resolve item_type so Card 3 switches profile immediately
  const targetType = extracted.item_type || resolveItemType(
    patch.category || form.category,
    patch.item_name || form.item_name,
    Boolean(form.is_vinescout)
  );
  if (targetType && (overwrite && (!overrideSet || overrideSet.has('item_type')) || !form.item_type)) {
    if (targetType !== form.item_type) patch.item_type = targetType;
  }

  if (Array.isArray(extracted.image_urls) && extracted.image_urls.length > 0) {
    if (overwrite || !Array.isArray(form.image_urls) || form.image_urls.length === 0) {
      patch.image_urls = extracted.image_urls;
    }
  }

  if (Array.isArray(extracted.features) && extracted.features.length > 0) {
    const featText = extracted.features.join('\n');
    if ((overwrite && (!overrideSet || overrideSet.has('features'))) || !String(form.features || '').trim()) {
      patch.features = featText;
    }
  }

  // Issue 2: Canonical single-value-per-key specs enforcement + quarantine
  const canonicalPost = {
    cert_number: patch.cert_number || form.cert_number || '',
    team_or_band: patch.team_or_band || form.team_or_band || '',
    athlete_person: patch.athlete_person || form.athlete_person || '',
    brand: cleanBrandValue(patch.brand !== undefined ? patch.brand : form.brand),
    item_condition: patch.item_condition || form.item_condition || ''
  };
  let specsNotices = [];
  if (extracted.specs && typeof extracted.specs === 'object' && Object.keys(extracted.specs).length > 0) {
    const canWriteSpecs = !String(form.specs || '').trim() || (overwrite && (!overrideSet || overrideSet.has('specs')));
    const canonSingle = canonicalizeSpecsSingleValue(extracted.specs, canonicalPost);
    specsNotices = [...canonSingle.notices];
    for (const q of canonSingle.quarantined) {
      addQuarantine(q.field, q.proposed_value, q.record_value, q.reason_code, q.message);
    }
    const aspectArr = canonSingle.specs
      .split(/\r?\n/)
      .map(line => {
        const idx = line.indexOf(':');
        if (idx <= 0) return null;
        return { name: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
      })
      .filter(Boolean);
    if (aspectArr.length > 0 && canWriteSpecs) {
      const mergedSpecs = (overwrite && (!overrideSet || overrideSet.has('specs')) || !String(form.specs || '').trim() || !mergeAspectsIntoSpecs)
        ? aspectArr.map(a => `${a.name}: ${a.value}`).join('\n')
        : mergeAspectsIntoSpecs(form.specs || '', aspectArr);
      const finalSanitized = sanitizeSpecsWithCanonical(mergedSpecs, canonicalPost);
      if (finalSanitized.notices.length > 0) {
        specsNotices = Array.from(new Set([...specsNotices, ...finalSanitized.notices]));
      }
      if (finalSanitized.specs !== String(form.specs || '').trim()) {
        patch.specs = finalSanitized.specs;
      }
    } else if (aspectArr.length > 0 && !canWriteSpecs) {
      for (const a of aspectArr) {
        const existingSpecMatch = new RegExp(`^${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`, 'im').test(String(form.specs || ''));
        if (existingSpecMatch) {
          addQuarantine(`specs.${a.name}`, a.value, '(existing)', 'SPECS_CONFLICT_NON_BLANK', `Specs field "${a.name}" already populated; Fill Blank skipped.`);
        }
      }
    }
  }

  const applyBool = (key, nextBool) => {
    if (overwrite && (!overrideSet || overrideSet.has(key))) {
      if (Boolean(nextBool) !== Boolean(form[key])) patch[key] = Boolean(nextBool);
    } else if (nextBool && !form[key]) {
      patch[key] = true;
    }
  };
  applyBool('is_wearable', extracted.is_wearable);
  applyBool('is_custom_jersey', extracted.is_custom_jersey);
  applyBool('is_pickguard_guitar', extracted.is_pickguard_guitar);
  if (hasContainerPhotoEvidence('case', photoEvidence, inspectedPhotoTypes)) {
    applyBool('case_included', extracted.case_included);
  } else if (overwrite && overrideSet && overrideSet.has('case_included')) {
    applyBool('case_included', extracted.case_included);
  }
  if (extracted.media_included && overwrite && (!overrideSet || overrideSet.has('media_included'))) {
    patch.media_included = true;
  }

  const appliedKeys = Object.keys(patch);
  const auditSummary = buildAiApplyAuditSummary({
    scope: 'photo_interpret',
    fieldsFilled: appliedKeys,
    conflictsBlocked: conflictsBlocked.map(c => c.field),
    overriddenFields,
    modelOutputHash,
    coverage
  });
  if (quarantinedFields.length > 0) {
    auditSummary.quarantined_fields = quarantinedFields;
  }

  return {
    patch,
    appliedKeys,
    conflictsBlocked,
    quarantinedFields,
    specsNotices,
    unmeasuredFields: evaluation.unmeasuredFields || [],
    auditSummary
  };
}

/**
 * Single source of truth for Fill Blank offered count, applied count, and highlighted count.
 */
export function computeFillBlankPlan(form = {}, rawExtracted = null, opts = {}) {
  return applyExtractionToForm(form, rawExtracted, { ...opts, overwrite: false });
}
