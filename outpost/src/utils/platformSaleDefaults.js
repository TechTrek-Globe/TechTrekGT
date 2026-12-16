import { DEFAULT_PLATFORMS } from '../../functions/utils/platforms.js';
import { DEFAULT_PLATFORM_FEE_PCT, DEFAULT_PLATFORM_FLAT_FEE } from '../../functions/utils/constants.js';

const EXTRA_PLATFORM_FALLBACKS = [
  { name: 'Whatnot', fee_pct: 0.08, flat_fee: 0.30, notes: '8% + $0.30 live auction platform' },
  { name: 'Poshmark', fee_pct: 0.20, flat_fee: 0, notes: '20% seller fee' },
  { name: 'SidelineSwap', fee_pct: 0.12, flat_fee: 0.50, notes: '12% + $0.50 seller fee' },
  { name: 'StockX', fee_pct: 0.10, flat_fee: 0, notes: '10% seller fee' },
  { name: 'Private Sale', fee_pct: 0, flat_fee: 0, notes: 'No fees - local pickup' },
  { name: 'Reverb', fee_pct: 0.0819, flat_fee: 0.49, notes: '5% selling fee + 3.19% + $0.49 processing' }
];

/**
 * Returns true if the selected platform is a local/in-person pickup channel
 * with no outbound shipping, buyer shipping, or marketplace ad/processing fees.
 *
 * @param {string} platformName
 * @param {object|null} [platformRecord]
 * @returns {boolean}
 */
export function isLocalPickupPlatform(platformName = '', platformRecord = null) {
  const name = String(platformName || '').trim().toLowerCase();
  const notes = String(platformRecord?.notes || '').trim().toLowerCase();
  if (/\bshipped\b|\bshipping\b/.test(name)) return false;
  return /\blocal\b|\bpickup\b|\bcraigslist\b|\bprivate\s*sale\b|\bcash\b|\bin[\s-]?person\b/.test(name) ||
    /\blocal\s*(?:only|pickup)\b/.test(notes);
}

/**
 * Finds the matching platform configuration from user-configured platforms first,
 * falling back to DEFAULT_PLATFORMS and extra marketplace presets.
 *
 * @param {string} platformName
 * @param {Array<object>} [platformsList=[]]
 * @returns {object|null}
 */
export function findPlatformRecord(platformName, platformsList = []) {
  const target = String(platformName || '').trim().toLowerCase();
  if (!target) return null;

  const userMatch = (platformsList || []).find(
    p => String(p?.name || '').trim().toLowerCase() === target
  );
  if (userMatch) return userMatch;

  const defaultMatch = DEFAULT_PLATFORMS.find(
    p => p.name.toLowerCase() === target
  );
  if (defaultMatch) return defaultMatch;

  const extraMatch = EXTRA_PLATFORM_FALLBACKS.find(
    p => p.name.toLowerCase() === target
  );
  return extraMatch || null;
}

/**
 * Resolves exact fee rates, shipping defaults, and ad/processing fee defaults
 * for a selected selling platform when logging or editing a sale.
 *
 * @param {string} platformName
 * @param {Array<object>} [platformsList=[]]
 * @param {object|null} [item=null]
 * @returns {{
 *   platformName: string,
 *   isLocal: boolean,
 *   feePctFraction: number,
 *   platformFeePct: string,
 *   platformFlatFee: string,
 *   buyerShippingPaid: string,
 *   actualShippingCost: string,
 *   paymentProcessingAmt: string,
 *   promotedListingFee: string
 * }}
 */
export function resolvePlatformSaleDefaults(platformName, platformsList = [], item = null) {
  const record = findPlatformRecord(platformName, platformsList);
  const isLocal = isLocalPickupPlatform(platformName, record);

  const feePctFraction = record && Number.isFinite(Number(record.fee_pct))
    ? Number(record.fee_pct)
    : (isLocal ? 0 : DEFAULT_PLATFORM_FEE_PCT);
  const flatFeeNum = record && Number.isFinite(Number(record.flat_fee))
    ? Number(record.flat_fee)
    : (isLocal ? 0 : DEFAULT_PLATFORM_FLAT_FEE);

  const platformFeePct = String(parseFloat((feePctFraction * 100).toFixed(4)));
  const platformFlatFee = flatFeeNum.toFixed(2);

  if (isLocal) {
    return {
      platformName: record?.name || platformName,
      isLocal: true,
      feePctFraction,
      platformFeePct,
      platformFlatFee,
      buyerShippingPaid: '0.00',
      actualShippingCost: '0.00',
      paymentProcessingAmt: '0.00',
      promotedListingFee: '0.00'
    };
  }

  const buyerShip = Number(item?.buyer_shipping_cost || 0);
  const actualShip = Number(item?.est_shipping_cost || 0);

  return {
    platformName: record?.name || platformName,
    isLocal: false,
    feePctFraction,
    platformFeePct,
    platformFlatFee,
    buyerShippingPaid: (Number.isFinite(buyerShip) && buyerShip >= 0 ? buyerShip : 0).toFixed(2),
    actualShippingCost: (Number.isFinite(actualShip) && actualShip >= 0 ? actualShip : 0).toFixed(2),
    paymentProcessingAmt: '0.00',
    promotedListingFee: '0.00'
  };
}
