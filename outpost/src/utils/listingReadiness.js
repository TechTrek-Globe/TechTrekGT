import {
  computeListingCompleteness,
  deriveReadinessFromCompleteness
} from '../../functions/utils/listingCompleteness.js';

/**
 * Returns smart outbound shipping estimate defaults by category and framing status.
 *
 * @param {string} category
 * @param {string} [framingStatus]
 * @returns {number}
 */
export function getCategoryShippingDefault(category = '', framingStatus = '') {
  const cat = String(category || '').trim();
  const framing = String(framingStatus || '').trim();

  if (framing.startsWith('Framed') || cat === 'Framed Photo') return 18.00;
  if (cat === 'Guitar') return 45.00;
  if (cat === 'Helmet' || cat === 'Bat' || cat === 'Basketball') return 14.50;
  return 6.95;
}

/**
 * Evaluates listing readiness across 6 deterministic pre-sale checks derived
 * from the single shared computeListingCompleteness() rule list so Readiness,
 * Attention alerts, and Listing completeness never contradict each other.
 *
 * @param {object} item
 * @param {object} [options]
 */
export function computeListingReadiness(item = {}, options = {}) {
  const completeness = computeListingCompleteness(item, options);
  return deriveReadinessFromCompleteness(completeness);
}

/**
 * Evaluates whether an item matches a Data Health quick filter key.
 *
 * @param {object} item
 * @param {string} healthFilter
 * @returns {boolean}
 */
export function matchesDataHealthFilter(item, healthFilter = 'All') {
  if (!healthFilter || healthFilter === 'All') return true;
  const readiness = computeListingReadiness(item);
  switch (healthFilter) {
    case 'ready':
      return readiness.level === 'ready';
    case 'not_ready':
      return readiness.score < readiness.maxScore;
    case 'missing_photo':
      return !readiness.checks.photo;
    case 'missing_cert':
      return !readiness.checks.cert;
    case 'zero_shipping':
      return !readiness.checks.shipping;
    case 'below_floor':
      return readiness.checks.belowFloor;
    case 'no_ebay_link':
      return !String(item?.ebay_listing_id || '').trim() && !String(item?.bundle_parent?.ebay_listing_id || '').trim();
    default:
      return true;
  }
}
