import { isLocalPickupPlatform } from './platformSaleDefaults.js';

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
  if (['Electronics', 'Tools', 'Automotive', 'Home & Kitchen'].includes(cat)) return 9.50;
  if ([
    'Jersey', 'Clothing', 'Mini Helmet', 'Football', 'Glove',
    'Mask', 'CD / Vinyl', 'Album Flat', 'Pickguard', 'Drumhead'
  ].includes(cat)) {
    return 7.50;
  }
  if (cat === 'Card' || cat === 'Books & Media') return 4.75;
  return 6.50;
}

const UNCERTIFIED_AUTH_NAMES = new Set([
  '',
  'raw',
  'uncertified',
  'none',
  'other',
  'n/a',
  'unlabeled'
]);

/**
 * Evaluates listing readiness across 6 deterministic pre-sale checks.
 *
 * @param {object} item
 * @returns {{
 *   score: number,
 *   maxScore: number,
 *   level: 'ready'|'needs_info'|'blocked',
 *   checks: {
 *     photo: boolean,
 *     cost: boolean,
 *     shipping: boolean,
 *     condition: boolean,
 *     cert: boolean,
 *     floor: boolean,
 *     belowFloor: boolean
 *   },
 *   missing: string[],
 *   passed: string[]
 * }}
 */
export function computeListingReadiness(item = {}) {
  let attrs = {};
  if (item?.attributes) {
    if (typeof item.attributes === 'string') {
      try {
        const parsed = JSON.parse(item.attributes);
        if (parsed && typeof parsed === 'object') attrs = parsed;
      } catch (_) {}
    } else if (typeof item.attributes === 'object') {
      attrs = item.attributes;
    }
  }

  const missing = [];
  const passed = [];

  // 1. Primary photo attached
  const hasNotesImg = /\bhttps?:\/\/[^\s|]+\.(?:jpg|jpeg|png|webp)\b/i.test(String(item?.notes || ''));
  const photo = Boolean(
    Number(item?.image_count) > 0 ||
    item?.image_url ||
    item?.ebay_image_url ||
    attrs?.ebay_image_url ||
    attrs?.image_url ||
    (Array.isArray(attrs?.image_urls) && attrs.image_urls.some(Boolean)) ||
    hasNotesImg
  );
  if (photo) passed.push('Primary photo attached');
  else missing.push('Missing primary photo');

  // 2. Cost basis or Vine ETV set
  const isVine = Boolean(
    item?.is_vinescout ||
    attrs?.is_vinescout ||
    attrs?.source === 'amazon_vinescout' ||
    (typeof item?.invoice_ref === 'string' && item.invoice_ref.startsWith('AMAZON-'))
  );
  const cost = (Number(item?.true_total_cost) > 0) || (Number(item?.unit_price) > 0) || isVine;
  if (cost) passed.push('Cost basis set');
  else missing.push('Missing cost basis');

  // 3. Outbound shipping > $0 (exempt for local pickup channels)
  const isLocal = isLocalPickupPlatform(item?.platform || '');
  const shipping = isLocal || (Number(item?.est_shipping_cost) > 0);
  if (shipping) passed.push(isLocal ? 'Local pickup ($0 ship)' : 'Outbound shipping set');
  else missing.push('Zero est. shipping');

  // 4. Condition assigned
  const condition = Boolean(String(item?.item_condition || item?.condition || attrs?.condition || '').trim());
  if (condition) passed.push('Condition assigned');
  else missing.push('Missing condition');

  // 5. COA cert # recorded when authenticator is set
  const rawAuth = String(item?.authenticator || attrs?.authenticator || '').replace(/#.*$/, '').trim();
  const cleanAuthLower = rawAuth.toLowerCase();
  const requiresCert = Boolean(cleanAuthLower && !UNCERTIFIED_AUTH_NAMES.has(cleanAuthLower));
  const cert = !requiresCert || Boolean(String(item?.cert_number || attrs?.cert_number || '').trim());
  if (cert) passed.push(requiresCert ? 'COA cert # recorded' : 'No COA required');
  else missing.push('Missing COA cert #');

  // 6. Asking/Target price meets break-even floor
  const floorVal = Number(item?.floor_price || item?.min_sell_price) || 0;
  const listPrice = Number(item?.current_list_price) || 0;
  const ask = listPrice || Number(item?.suggested_list_price) || 0;
  const belowFloor = floorVal > 0 && listPrice > 0 && (Math.round(listPrice * 100) < Math.round(floorVal * 100));
  const floor = !belowFloor && (floorVal <= 0 || (ask > 0 && Math.round(ask * 100) >= Math.round(floorVal * 100)));
  if (floor) passed.push('Meets break-even floor');
  else missing.push(belowFloor ? 'List price below break-even floor' : 'Target price below break-even floor');

  const checks = { photo, cost, shipping, condition, cert, floor, belowFloor };
  const score = [photo, cost, shipping, condition, cert, floor].filter(Boolean).length;
  const maxScore = 6;
  const level = (belowFloor || score <= 2)
    ? 'blocked'
    : (score === maxScore ? 'ready' : 'needs_info');

  return {
    score,
    maxScore,
    level,
    checks,
    missing,
    passed
  };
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
    case 'missing_photo':
      return !readiness.checks.photo;
    case 'missing_cert':
      return !readiness.checks.cert;
    case 'zero_shipping':
      return !readiness.checks.shipping;
    case 'below_floor':
      return readiness.checks.belowFloor;
    default:
      return true;
  }
}
