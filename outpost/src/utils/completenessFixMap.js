/**
 * completenessFixMap.js - Deterministic deduction and rule target registry.
 * Maps every listing completeness deduction code and direct-fix Attention rule
 * to a real Item Modal tab, DOM anchor (data-fix-anchor), and inline banner copy.
 * Pure ESM (zero React/DOM/Node imports).
 */

import { LEGACY_TAB_ALIASES } from './itemModalTabs.js';

export const DEDUCTION_FIX_MAP = Object.freeze({
  missing_ebay_title: {
    tab: 'details',
    anchorId: 'fix-anchor-ebay-title',
    title: 'Add eBay Title',
    instructions: 'Add an eBay listing title (50 to 80 characters recommended for search reach).',
    actionType: 'focus_input'
  },
  title_too_long: {
    tab: 'details',
    anchorId: 'fix-anchor-ebay-title',
    title: 'Shorten eBay Title',
    instructions: 'Shorten the eBay title to 80 characters or fewer so it can publish to eBay.',
    actionType: 'focus_input'
  },
  title_short: {
    tab: 'details',
    anchorId: 'fix-anchor-ebay-title',
    title: 'Expand eBay Title',
    instructions: 'Expand the eBay title to 50-80 characters with key search terms (player, team, brand, cert).',
    actionType: 'focus_input'
  },
  description_empty: {
    tab: 'listing',
    anchorId: 'fix-anchor-listing-specs',
    title: 'Add eBay Description',
    instructions: 'Add a buyer-facing eBay listing description (200+ plain-text chars recommended).',
    actionType: 'open_listing_builder'
  },
  description_short: {
    tab: 'listing',
    anchorId: 'fix-anchor-listing-specs',
    title: 'Expand eBay Description',
    instructions: 'Expand the eBay description to 200+ plain-text characters with condition and authenticity details.',
    actionType: 'open_listing_builder'
  },
  missing_category_id: {
    tab: 'listing',
    anchorId: 'fix-anchor-ebay-specifics',
    title: 'Assign eBay Category ID',
    instructions: 'Assign an eBay leaf category ID in the Listing tab so required item specifics can be validated.',
    actionType: 'open_listing_builder'
  },
  required_aspects_unknown: {
    tab: 'details',
    anchorId: 'fix-anchor-ebay-specifics',
    title: 'Load Required Item Specifics',
    instructions: 'Load the eBay required specifics schema for this category so completeness can be scored accurately.',
    actionType: 'load_required_specifics'
  },
  missing_required_aspects: {
    tab: 'listing',
    anchorId: 'fix-anchor-ebay-specifics',
    title: 'Fill Required Item Specifics',
    instructions: 'Fill all missing required eBay item specifics in the Listing tab.',
    actionType: 'open_listing_builder'
  },
  few_aspects_filled: {
    tab: 'listing',
    anchorId: 'fix-anchor-ebay-specifics',
    title: 'Add More Item Specifics',
    instructions: 'Fill additional item specifics (8+ recommended for eBay search filters) in the Listing tab.',
    actionType: 'open_listing_builder'
  },
  missing_condition: {
    tab: 'details',
    anchorId: 'fix-anchor-condition',
    title: 'Select Item Condition',
    instructions: 'Select an item condition before listing.',
    actionType: 'focus_input'
  },
  missing_condition_descriptors: {
    tab: 'listing',
    anchorId: 'fix-anchor-condition',
    title: 'Fill Condition Descriptors',
    instructions: 'Fill required eBay condition descriptor(s) in the Listing tab.',
    actionType: 'open_listing_builder'
  },
  missing_photos: {
    tab: 'details',
    anchorId: 'fix-anchor-photos',
    title: 'Attach Listing Photos',
    instructions: 'Attach listing photos using Add Photo / Import via Link or pull from eBay.',
    actionType: 'expand_extractor'
  },
  photos_under_4: {
    tab: 'details',
    anchorId: 'fix-anchor-photos',
    title: 'Add More Photos (4+ Recommended)',
    instructions: 'Record at least 4 photos (or run Pull from eBay to sync the multi-photo snapshot count).',
    actionType: 'focus_section'
  },
  photos_under_8: {
    tab: 'details',
    anchorId: 'fix-anchor-photos',
    title: 'Add More Angles (8+ Recommended)',
    instructions: 'Add more angles (8+ photos recommended for maximum buyer trust and conversion).',
    actionType: 'focus_section'
  },
  missing_cert_number: {
    tab: 'details',
    anchorId: 'fix-anchor-auth-cert',
    title: 'Enter Certificate / Hologram #',
    instructions: 'Enter the authenticator certificate or hologram number.',
    actionType: 'focus_input'
  },
  cert_unverified: {
    tab: 'details',
    anchorId: 'fix-anchor-auth-cert',
    title: 'Verify Certificate Hologram',
    instructions: 'Verify the physical hologram on the authenticator lookup site, then click Mark Verified.',
    actionType: 'focus_section'
  },
  coa_unconfirmed: {
    tab: 'details',
    anchorId: 'fix-anchor-auth-cert',
    title: 'Confirm Paper COA',
    instructions: 'Confirm the non-numbered paper COA by clicking Confirm COA here or saving Photo Visual Review as Verified.',
    actionType: 'focus_section'
  },
  missing_weight_oz: {
    tab: 'details',
    anchorId: 'fix-anchor-package-specs',
    title: 'Add Package Weight (oz)',
    instructions: 'Add package weight in ounces for accurate shipping quotes.',
    actionType: 'focus_input'
  },
  missing_package_dims: {
    tab: 'details',
    anchorId: 'fix-anchor-package-specs',
    title: 'Add Package Dimensions (in)',
    instructions: 'Add package length, width, and height in inches.',
    actionType: 'focus_input'
  },
  shipping_estimate_low: {
    tab: 'listing',
    anchorId: 'fix-anchor-outbound-shipping',
    title: 'Update Outbound Shipping Estimate',
    instructions: 'Set estimated outbound label cost to at least $6.95 (or pick a preset pill) on the Listing tab.',
    actionType: 'focus_input'
  },
  price_zero_or_missing: {
    tab: 'listing',
    anchorId: 'fix-anchor-pricing-controls',
    title: 'Set Active Asking Price',
    instructions: 'Set a Listing Price greater than $0.00 (or check Comps below in the Price section).',
    actionType: 'open_comps'
  },
  price_below_floor: {
    tab: 'listing',
    anchorId: 'fix-anchor-pricing-controls',
    title: 'Asking Price Below Floor',
    instructions: 'Raise Listing Price to meet the break-even floor, or review floor and COGS assumptions.',
    actionType: 'open_comps'
  },
  missing_floor_price: {
    tab: 'listing',
    anchorId: 'fix-anchor-floor-price',
    title: 'Set Hard Floor Price',
    instructions: 'Set a Hard Floor Price or ensure Total Landed COGS is populated so break-even floor is protected.',
    actionType: 'focus_input'
  },
  storage_location: {
    tab: 'details',
    anchorId: 'fix-anchor-storage-location',
    title: 'Assign Storage Location',
    instructions: 'Assign a storage bin or rack location for quick fulfillment.',
    actionType: 'focus_input'
  },
  photo_url_broken: {
    tab: 'details',
    anchorId: 'fix-anchor-photo-verification',
    title: 'Fix Broken Photo URL',
    instructions: 'Run Check Photo Health to identify broken image URLs and replace them.',
    actionType: 'focus_section'
  },
  photo_duplicate_across_items: {
    tab: 'details',
    anchorId: 'fix-anchor-photo-verification',
    title: 'Review Duplicate Primary Photo',
    instructions: 'Confirm this item uses its own distinct primary photo to avoid buyer confusion.',
    actionType: 'focus_section'
  },
  photo_ebay_parity_drift: {
    tab: 'details',
    anchorId: 'fix-anchor-photo-verification',
    title: 'Align Outpost vs eBay Photos',
    instructions: 'Compare local Outpost photos against the eBay snapshot baseline and re-check photo health.',
    actionType: 'focus_section'
  },
  photo_hologram_mismatch: {
    tab: 'details',
    anchorId: 'fix-anchor-photo-verification',
    title: 'Resolve Hologram / Cert Mismatch',
    instructions: 'Update the Photo Visual Review status after confirming the physical hologram against the record.',
    actionType: 'focus_section'
  },
  cert_or_auth_reconcile_mismatch: {
    tab: 'details',
    anchorId: 'fix-anchor-auth-cert',
    title: 'Reconcile Authenticator / Cert',
    instructions: 'Confirm the authenticator and cert details match the physical item and eBay listing.',
    actionType: 'focus_section'
  }
});

/**
 * Resolves a completeness deduction object or string code into a guided fix target.
 * @param {object|string} deductionOrCode
 * @returns {{
 *   code: string,
 *   tab: string,
 *   anchorId: string,
 *   title: string,
 *   instructions: string,
 *   actionType: string,
 *   points: number|null,
 *   message: string|null
 * }}
 */
export function resolveGuidedFixTarget(deductionOrCode) {
  const isObj = deductionOrCode && typeof deductionOrCode === 'object';
  const code = String(isObj ? (deductionOrCode.code || '') : (deductionOrCode || '')).trim();
  const entry = DEDUCTION_FIX_MAP[code] || null;
  const rawFallbackTab = isObj && deductionOrCode.fix?.tab ? deductionOrCode.fix.tab : 'details';
  const fallbackTab = LEGACY_TAB_ALIASES[rawFallbackTab] || rawFallbackTab;
  const fallbackAnchor = isObj && deductionOrCode.fix?.anchor ? deductionOrCode.fix.anchor : '';

  return {
    code,
    tab: entry?.tab || fallbackTab,
    anchorId: entry?.anchorId || fallbackAnchor,
    title: entry?.title || 'Resolve Listing Issue',
    instructions: entry?.instructions || (isObj && deductionOrCode.message ? deductionOrCode.message : 'Review and update this section.'),
    actionType: entry?.actionType || 'focus_section',
    points: isObj && Number.isFinite(Number(deductionOrCode.points)) ? Number(deductionOrCode.points) : null,
    message: isObj && deductionOrCode.message ? String(deductionOrCode.message) : null
  };
}
