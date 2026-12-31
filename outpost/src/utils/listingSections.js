/**
 * listingSections.js - Pure ESM registry, sync-status resolver, reconcile field mapper,
 * and plain-English conflict guidance for Outpost's unified 8-section Listing Builder
 * and Reconcile conflict resolver (T3).
 * Zero React/DOM imports so Node unit tests can import directly.
 */

export const LISTING_SECTIONS = Object.freeze([
  Object.freeze({
    key: 'title',
    number: 1,
    title: 'Title',
    anchorId: 'fix-anchor-listing-section-title',
    fields: Object.freeze(['title']),
    pullFields: Object.freeze(['title']),
    pushFields: Object.freeze(['title']),
    pushProtected: false,
    description: 'Listing headline shown in eBay search results (max 80 chars).'
  }),
  Object.freeze({
    key: 'subtitle',
    number: 2,
    title: 'Subtitle',
    anchorId: 'fix-anchor-listing-section-subtitle',
    fields: Object.freeze(['subtitle']),
    pullFields: Object.freeze(['subtitle']),
    pushFields: Object.freeze(['subtitle']),
    pushProtected: true,
    description: 'Optional extra line below title (max 55 chars; eBay may charge an upgrade fee).'
  }),
  Object.freeze({
    key: 'description',
    number: 3,
    title: 'Description',
    anchorId: 'fix-anchor-listing-specs',
    fields: Object.freeze(['description']),
    pullFields: Object.freeze(['description']),
    pushFields: Object.freeze(['description']),
    pushProtected: false,
    description: 'Buyer-facing HTML copy, specs, bullet features, and included items.'
  }),
  Object.freeze({
    key: 'aspects',
    number: 4,
    title: 'Item Specifics',
    anchorId: 'fix-anchor-ebay-specifics',
    fields: Object.freeze(['aspects', 'category_id']),
    pullFields: Object.freeze(['aspects', 'category_id']),
    pushFields: Object.freeze(['aspects']),
    pushProtected: false,
    description: 'Leaf category and structured eBay item specifics.'
  }),
  Object.freeze({
    key: 'condition',
    number: 5,
    title: 'Condition',
    anchorId: 'fix-anchor-listing-section-condition',
    fields: Object.freeze(['condition', 'condition_description']),
    pullFields: Object.freeze(['condition', 'condition_description']),
    pushFields: Object.freeze(['condition']),
    pushProtected: false,
    description: 'Condition grade, descriptors, and buyer-facing condition notes.'
  }),
  Object.freeze({
    key: 'photos',
    number: 6,
    title: 'Photos',
    anchorId: 'fix-anchor-listing-section-photos',
    fields: Object.freeze(['image_urls']),
    pullFields: Object.freeze(['image_urls']),
    pushFields: Object.freeze(['image_urls']),
    pushProtected: true,
    description: 'Live gallery comparison (manage uploads/order on Details tab).'
  }),
  Object.freeze({
    key: 'price_offers',
    number: 7,
    title: 'Price & Offers',
    anchorId: 'fix-anchor-pricing-controls',
    fields: Object.freeze(['current_list_price', 'ebay_promoted_rate']),
    pullFields: Object.freeze(['current_list_price', 'ebay_promoted_rate']),
    pushFields: Object.freeze(['current_list_price']),
    pushProtected: true,
    description: 'Single editable listing price, suggested price, floor, comps, and offers.'
  }),
  Object.freeze({
    key: 'shipping_returns',
    number: 8,
    title: 'Shipping & Returns',
    anchorId: 'fix-anchor-outbound-shipping',
    fields: Object.freeze(['buyer_shipping_cost', 'shipping_policy', 'return_policy']),
    pullFields: Object.freeze(['buyer_shipping_cost']),
    pushFields: Object.freeze([]),
    pushProtected: true,
    description: 'Buyer shipping, estimated label cost, and eBay business policy summary.'
  })
]);

export const SECTION_BY_KEY = Object.freeze(
  Object.fromEntries(LISTING_SECTIONS.map(s => [s.key, s]))
);

export const SECTION_STATUS_META = Object.freeze({
  not_compared: Object.freeze({
    key: 'not_compared',
    label: 'Not compared',
    badgeClass: 'bg-slate-800/90 text-slate-300 border-slate-700'
  }),
  in_sync: Object.freeze({
    key: 'in_sync',
    label: 'In sync',
    badgeClass: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
  }),
  differs: Object.freeze({
    key: 'differs',
    label: 'Differs',
    badgeClass: 'bg-rose-500/15 text-rose-200 border-rose-500/40'
  }),
  outpost_newer: Object.freeze({
    key: 'outpost_newer',
    label: 'Outpost newer',
    badgeClass: 'bg-amber-500/15 text-amber-200 border-amber-500/40'
  }),
  ebay_newer: Object.freeze({
    key: 'ebay_newer',
    label: 'eBay newer',
    badgeClass: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/40'
  }),
  draft: Object.freeze({
    key: 'draft',
    label: 'Outpost draft',
    badgeClass: 'bg-slate-800 text-slate-300 border-slate-700'
  }),
  omitted_by_ebay_api: Object.freeze({
    key: 'omitted_by_ebay_api',
    label: 'Not returned by eBay API',
    badgeClass: 'bg-amber-500/15 text-amber-200 border-amber-500/35'
  })
});

const FIELD_TO_SECTION_KEY = Object.freeze({
  title: 'title',
  ebay_title: 'title',
  subtitle: 'subtitle',
  ebay_subtitle: 'subtitle',
  description: 'description',
  ebay_description: 'description',
  description_html: 'description',
  aspects: 'aspects',
  ebay_aspects: 'aspects',
  category_id: 'aspects',
  condition: 'condition',
  item_condition: 'condition',
  ebay_condition: 'condition',
  condition_description: 'condition',
  ebay_condition_description: 'condition',
  condition_notes: 'condition',
  image_urls: 'photos',
  image_url: 'photos',
  current_list_price: 'price_offers',
  price: 'price_offers',
  ebay_promoted_rate: 'price_offers',
  boost_pct: 'price_offers',
  buyer_shipping_cost: 'shipping_returns',
  est_shipping_cost: 'shipping_returns',
  shipping_policy: 'shipping_returns',
  return_policy: 'shipping_returns'
});

const HUMAN_CONDITION_DISPLAY = Object.freeze({
  NEW: 'New',
  NEW_OTHER: 'New - Other',
  NEW_WITH_DEFECTS: 'New with defects',
  LIKE_NEW: 'Used - Like New',
  USED_EXCELLENT: 'Used - Excellent',
  USED_VERY_GOOD: 'Pre-owned - Very Good',
  USED_GOOD: 'Pre-owned - Good',
  USED_ACCEPTABLE: 'Pre-owned - Acceptable',
  FOR_PARTS_OR_NOT_WORKING: 'For parts or not working',
  MANUFACTURER_REFURBISHED: 'Manufacturer Refurbished',
  CERTIFIED_REFURBISHED: 'Certified Refurbished',
  EXCELLENT_REFURBISHED: 'Excellent Refurbished',
  VERY_GOOD_REFURBISHED: 'Very Good Refurbished',
  GOOD_REFURBISHED: 'Good Refurbished',
  REFURBISHED: 'Refurbished'
});

/**
 * Formats a raw eBay condition enum or Outpost condition label for plain-English UI display.
 * Preserves explicit human labels when already formatted (e.g. "Used - Like New").
 */
export function formatConditionDisplay(raw) {
  if (raw === null || raw === undefined) return '(blank)';
  const clean = String(raw).trim();
  if (!clean) return '(blank)';
  const upper = clean.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(HUMAN_CONDITION_DISPLAY, upper)) {
    return HUMAN_CONDITION_DISPLAY[upper];
  }
  return clean;
}

/**
 * Maps any sync or reconcile field name to its owning Listing Builder section key.
 * Returns null when the field is not owned by the 8 Listing sections (e.g. cert_number).
 */
export function mapReconcileFieldToSection(fieldName) {
  const key = String(fieldName || '').trim().toLowerCase();
  if (!key) return null;
  return FIELD_TO_SECTION_KEY[key] || null;
}

const STATUS_PRIORITY = Object.freeze({
  differs: 4,
  ebay_newer: 3,
  outpost_newer: 2,
  in_sync: 1,
  not_compared: 0,
  draft: 0
});

/**
 * Computes the single section status key ('not_compared' | 'in_sync' | 'differs' | 'outpost_newer' | 'ebay_newer' | 'draft').
 */
export function resolveSectionSyncStatus(sectionOrKey, {
  isLinked = true,
  hasLiveComparison,
  fieldSyncStatus = null,
  changedFieldSet = null
} = {}) {
  if (!isLinked) return 'draft';
  const section = typeof sectionOrKey === 'string' ? SECTION_BY_KEY[sectionOrKey] : sectionOrKey;
  const statusMap = fieldSyncStatus && typeof fieldSyncStatus === 'object' ? fieldSyncStatus : {};
  const compared = hasLiveComparison !== undefined
    ? Boolean(hasLiveComparison)
    : Object.keys(statusMap).length > 0;
  if (!compared) return 'not_compared';
  if (!section) return 'in_sync';
  const changed = changedFieldSet instanceof Set
    ? changedFieldSet
    : new Set(Array.isArray(changedFieldSet) ? changedFieldSet : []);

  // Canonical model statuses (including 'not_compared') win over the legacy fallback so a section
  // is never labelled In sync when nothing was actually compared.
  let winner = null;
  for (const field of section.fields) {
    let fStatus = statusMap[field];
    if (!fStatus) {
      fStatus = changed.has(field) ? 'differs' : 'in_sync';
    }
    if (winner === null || (STATUS_PRIORITY[fStatus] ?? 0) > (STATUS_PRIORITY[winner] ?? 0)) {
      winner = fStatus;
    }
  }
  return winner || 'in_sync';
}

/**
 * Builds the default expanded section keys on mount, keeping at most `maxAutoOpen`
 * open to stay within the 1920x800 <= 1600px vertical height budget.
 */
export function selectDefaultOpenSections(sectionStatuses = {}, { maxAutoOpen = 2, mode = 'listing' } = {}) {
  if (mode === 'reconcile') {
    const active = LISTING_SECTIONS
      .filter(s => sectionStatuses[s.key] && sectionStatuses[s.key] !== 'in_sync' && sectionStatuses[s.key] !== 'draft')
      .map(s => s.key);
    return active.length > 0 ? active : ['title'];
  }
  const flagged = LISTING_SECTIONS
    .filter(s => ['differs', 'ebay_newer', 'outpost_newer'].includes(sectionStatuses[s.key]))
    .map(s => s.key);
  if (flagged.length > 0) return flagged.slice(0, maxAutoOpen);
  return ['title', 'price_offers'].slice(0, maxAutoOpen);
}

/**
 * Builds a plain-English conflict guidance object for Attention cards and unified SyncDiffModal.
 */
export function buildConflictGuidance({ field, localValue, ebayValue, sku = '', itemName = '' } = {}) {
  const rawField = String(field || '').trim().toLowerCase();
  const sectionKey = mapReconcileFieldToSection(rawField) || 'condition';
  const section = SECTION_BY_KEY[sectionKey];
  const sectionLabel = section ? section.title : rawField;
  const isCondition = rawField === 'condition' || rawField === 'item_condition' || rawField === 'ebay_condition';
  const localDisplay = isCondition
    ? formatConditionDisplay(localValue)
    : (localValue === null || localValue === undefined || String(localValue).trim() === '' ? '(blank)' : String(localValue));
  const ebayDisplay = isCondition
    ? formatConditionDisplay(ebayValue)
    : (ebayValue === null || ebayValue === undefined || String(ebayValue).trim() === '' ? '(blank)' : String(ebayValue));

  const itemRef = sku ? `${sku}${itemName ? ` (${itemName})` : ''}` : (itemName || 'This item');

  if (isCondition) {
    return {
      sectionKey,
      sectionLabel,
      localDisplay,
      ebayDisplay,
      recommendedAction: ebayDisplay !== '(blank)' ? 'pull_ebay' : 'push_outpost',
      consequence: `${itemRef}: Outpost says "${localDisplay}" while your live eBay listing says "${ebayDisplay}". Buyers see eBay's condition, and automatic sync pauses this field until you pick one.`,
      recommendation: ebayDisplay !== '(blank)'
        ? `Recommended: Choose "${ebayDisplay}" (Use eBay) if the live listing condition is accurate to avoid buyer disputes, or push "${localDisplay}" (Use Outpost) if eBay is wrong.`
        : `Recommended: Push "${localDisplay}" (Use Outpost) to fill the blank eBay condition.`
    };
  }

  return {
    sectionKey,
    sectionLabel,
    localDisplay,
    ebayDisplay,
    recommendedAction: 'review',
    consequence: `${itemRef}: Outpost ${sectionLabel} ("${localDisplay}") differs from live eBay ("${ebayDisplay}"). Automatic sync pauses this section until resolved.`,
    recommendation: `Recommended: Open ${sectionLabel} below, compare Outpost copy vs eBay live copy, and choose Use eBay or Use Outpost.`
  };
}

/**
 * Pure helper computing comparison rows for all 8 sections from preview + form state.
 */
export function buildSectionComparisonModel({
  isLinked = false,
  preview = null,
  fieldSyncStatus = null
} = {}) {
  const fieldsList = Array.isArray(preview?.fields) ? preview.fields : [];
  const fieldByName = new Map(fieldsList.map(f => [f.field, f]));
  const changedSet = new Set(
    (Array.isArray(preview?.changed_fields) ? preview.changed_fields : []).map(f => f.field)
  );
  const statusMap = fieldSyncStatus || preview?.field_sync_status || {};

  const hasLiveComparison = Boolean(preview || Object.keys(statusMap).length > 0);
  return LISTING_SECTIONS.map(section => {
    const entries = section.fields.map(f => fieldByName.get(f)).filter(Boolean);
    let status = resolveSectionSyncStatus(section, {
      isLinked,
      hasLiveComparison,
      fieldSyncStatus: statusMap,
      changedFieldSet: changedSet
    });
    let hasDiff = entries.some(e => e.changed) || ['differs', 'ebay_newer', 'outpost_newer'].includes(status);
    if (section.key === 'description') {
      const descEntry = entries.find(e => e.field === 'description');
      if (descEntry?.suppressed) {
        status = 'not_compared';
        hasDiff = false;
      } else if (descEntry?.omitted_by_ebay_api) {
        status = 'omitted_by_ebay_api';
        hasDiff = false;
      }
    }
    return {
      section,
      status,
      statusMeta: SECTION_STATUS_META[status] || SECTION_STATUS_META.not_compared,
      entries,
      hasDiff
    };
  });
}
