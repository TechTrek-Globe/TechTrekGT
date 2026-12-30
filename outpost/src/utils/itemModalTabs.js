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

export const LAST_MODAL_TAB_STORAGE_KEY = 'outpost_item_modal_last_tab_v1';

export const FIX_ANCHOR_ALIASES = Object.freeze({
  'item-photo-manager': 'fix-anchor-photos',
  'fix-anchor-list-price': 'fix-anchor-pricing-controls'
});

export const VALID_TAB_IDS = new Set(ITEM_MODAL_TABS.map(t => t.id));

/**
 * Safely reads the last-visited Item Edit Modal tab from sessionStorage.
 * @returns {string|null}
 */
export function getLastVisitedModalTab() {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const val = String(sessionStorage.getItem(LAST_MODAL_TAB_STORAGE_KEY) || '').trim().toLowerCase();
    return VALID_TAB_IDS.has(val) ? val : null;
  } catch (_) {
    return null;
  }
}

/**
 * Safely stores the last-visited Item Edit Modal tab in sessionStorage.
 * @param {string} tabId
 */
export function setLastVisitedModalTab(tabId) {
  const val = String(tabId || '').trim().toLowerCase();
  if (!VALID_TAB_IDS.has(val)) return;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(LAST_MODAL_TAB_STORAGE_KEY, val);
    }
  } catch (_) {}
}

/**
 * Normalizes guided fix objects from both T1 shorthand ({ anchor: '...' })
 * and DEDUCTION_FIX_MAP ({ anchorId: '...' }) shapes.
 * @param {object|null|undefined} guide
 * @returns {object|null}
 */
export function normalizeFixGuide(guide) {
  if (!guide || typeof guide !== 'object') return null;
  const rawAnchor = String(guide.anchorId || guide.anchor || '').trim();
  const resolvedAnchor = FIX_ANCHOR_ALIASES[rawAnchor] || rawAnchor;
  if (guide.anchorId === resolvedAnchor && (!rawAnchor || rawAnchor === resolvedAnchor)) {
    return guide;
  }
  return {
    ...guide,
    anchorId: resolvedAnchor,
    ...(rawAnchor && rawAnchor !== resolvedAnchor ? { rawAnchorId: rawAnchor } : {})
  };
}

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
  const normalized = normalizeFixGuide(guide);
  if (normalized.anchorId === 'fix-anchor-package-specs' && !trackShippingPackage) return null;
  if (normalized.anchorId === 'fix-anchor-storage-location' && !trackStorageLocation) return null;
  return normalized;
}

/**
 * Resolves initial modal tab and fix guide with strict deep-link precedence:
 *   1. Explicit initialFixGuide or explicit non-empty initialTab always wins.
 *   2. Standard Edit open (initialTab null/undefined/''/'auto', no fix guide)
 *      uses lastVisitedTab from sessionStorage, else DEFAULT_ITEM_MODAL_TAB ('details').
 *      If lastVisitedTab is 'vine' on a non-Vine item, falls back silently to 'details'.
 */
export function resolveInitialItemModalNav({
  initialTab = null,
  initialFixGuide = null,
  lastVisitedTab = null,
  isSold = false,
  isVine = false,
  trackShippingPackage = true,
  trackStorageLocation = true
} = {}) {
  const sanitizedGuide = sanitizeFixGuideForSettings(initialFixGuide, {
    trackShippingPackage,
    trackStorageLocation
  });
  if (initialFixGuide && !sanitizedGuide) {
    return { tab: 'details', guide: null };
  }

  const rawReq = String(initialTab || '').trim().toLowerCase();
  const isExplicitTab = Boolean(rawReq && rawReq !== 'auto');

  if (isExplicitTab || sanitizedGuide) {
    const targetReq = isExplicitTab ? rawReq : (sanitizedGuide?.tab || DEFAULT_ITEM_MODAL_TAB);
    const resolved = resolveItemModalTab(targetReq, { isSold, isVine });
    if (resolved.redirectedFromVine) {
      return { tab: 'details', guide: VINE_TOGGLE_GUIDE };
    }
    return { tab: resolved.tab, guide: sanitizedGuide };
  }

  const sessionTab = String(lastVisitedTab || '').trim().toLowerCase();
  if (sessionTab && VALID_TAB_IDS.has(sessionTab)) {
    const resolved = resolveItemModalTab(sessionTab, { isSold, isVine });
    return { tab: resolved.redirectedFromVine ? 'details' : resolved.tab, guide: null };
  }

  return { tab: DEFAULT_ITEM_MODAL_TAB, guide: null };
}
