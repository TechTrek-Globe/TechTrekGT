/**
 * itemModalTabs.js - Single source of truth for Item Edit Modal tab registry,
 * legacy alias resolution, conditional Vine redirection, and settings-aware
 * guided fix sanitization.
 * Pure ESM (zero React/DOM/Node imports).
 */

export const ITEM_MODAL_TABS = Object.freeze([
  Object.freeze({ id: 'details',   label: 'Details',          shortLabel: 'Details',  icon: 'Tag' }),
  Object.freeze({ id: 'pricing',   label: 'Pricing & Profit', shortLabel: 'Pricing',  icon: 'DollarSign' }),
  Object.freeze({ id: 'readiness', label: 'Readiness',        shortLabel: 'Ready',    icon: 'ClipboardCheck' }),
  Object.freeze({
    id: 'listing',
    label: 'Listing',
    soldLabel: 'Sale',
    shortLabel: 'List',
    soldShortLabel: 'Sale',
    icon: 'ShoppingBag',
    soldIcon: 'Receipt'
  }),
  Object.freeze({ id: 'activity',  label: 'Activity',         shortLabel: 'Activity', icon: 'Activity' }),
  Object.freeze({ id: 'vine',      label: 'Vine',             shortLabel: 'Vine',     icon: 'Sparkles', conditional: 'vine' })
]);

export const DEFAULT_ITEM_MODAL_TAB = 'details';

export const VALID_TAB_IDS = new Set(ITEM_MODAL_TABS.map(t => t.id));

export const LEGACY_TAB_ALIASES = Object.freeze({
  financial: 'pricing',
  listing_pricing: 'pricing',
  comps: 'pricing',
  performance: 'activity',
  history: 'activity',
  vinescout: 'vine',
  sale: 'listing'
});

/**
 * Resolves any requested tab ID (current or legacy) to a valid consolidated tab ID.
 * If the resolved tab is 'vine' and the item is not designated as a Vine item,
 * redirects cleanly to 'details' with redirectedFromVine: true.
 * @param {string} requested
 * @param {{ isSold?: boolean, isVine?: boolean }} [options]
 * @returns {{ tab: string, redirectedFromVine: boolean }}
 */
export function resolveItemModalTab(requested, { isSold = false, isVine = false } = {}) {
  const raw = String(requested || '').trim().toLowerCase();
  if (!raw) {
    return { tab: DEFAULT_ITEM_MODAL_TAB, redirectedFromVine: false };
  }

  let resolved;
  if (raw === 'financial' || raw === 'listing_pricing') {
    resolved = isSold ? 'listing' : 'pricing';
  } else if (VALID_TAB_IDS.has(raw)) {
    resolved = raw;
  } else if (Object.prototype.hasOwnProperty.call(LEGACY_TAB_ALIASES, raw)) {
    resolved = LEGACY_TAB_ALIASES[raw];
  } else {
    resolved = DEFAULT_ITEM_MODAL_TAB;
  }

  if (resolved === 'vine' && !isVine) {
    return { tab: 'details', redirectedFromVine: true };
  }

  return { tab: resolved, redirectedFromVine: false };
}

export const VINE_TOGGLE_GUIDE = Object.freeze({
  code: 'vine_toggle',
  tab: 'details',
  anchorId: 'fix-anchor-vine-toggle',
  title: 'Turn On Vine Item',
  instructions: 'This item is not designated as a Vine item. Toggle Vine Item on to open the Vine tab.',
  actionType: 'focus_input',
  points: null,
  message: null
});

/**
 * Checks a boolean-like tracking flag on syncSettings (null/undefined defaults to ON).
 * @param {object|null|undefined} syncSettings
 * @param {string} key
 * @returns {boolean}
 */
export function isTrackingOn(syncSettings, key) {
  return Number(syncSettings?.[key] ?? 1) !== 0;
}

/**
 * Suppresses stale guided fix banners targeting conditionally hidden fields.
 * @param {object|null|undefined} guide
 * @param {{ trackShippingPackage?: boolean, trackStorageLocation?: boolean }} [options]
 * @returns {object|null}
 */
export function sanitizeFixGuideForSettings(
  guide,
  { trackShippingPackage = true, trackStorageLocation = true } = {}
) {
  if (!guide) return null;
  if (guide.anchorId === 'fix-anchor-package-specs' && !trackShippingPackage) return null;
  if (guide.anchorId === 'fix-anchor-storage-location' && !trackStorageLocation) return null;
  return guide;
}
