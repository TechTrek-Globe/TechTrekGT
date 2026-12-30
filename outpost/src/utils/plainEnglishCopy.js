/**
 * plainEnglishCopy.js - Single source of plain-English labels and inline
 * tooltip definitions for Outpost Dashboard and Inventory (T1).
 * Pure ESM (zero React/DOM imports).
 */

export const PLAIN_ENGLISH_LABELS = Object.freeze({
  blendedRoi: 'Return on Sold Cost',
  pipeline: 'Auto-Sync',
  pipelineStatus: 'Sync Status',
  breakEvenFloor: 'Break-Even Price',
  belowBreakEven: 'Below break-even',
  atBreakEven: 'At break-even',
  targetMarginFloor: 'Target Margin Price',
  feeDrift: 'Fee Mismatch',
  parityDrift: 'Photo Mismatch',
  subrequests: 'API calls',
  checksUsed: 'checks used',
  liquidation: 'Clearance (90d+)',
  qualityPrefix: 'Quality',
  floorMargin: 'Break-Even & Profit',
  cogs: 'Item Cost',
  photoLinkChecks: 'Broken / Mismatched Photos',
  photoCountGaps: 'Low / Missing Photos',
  fvf: 'eBay fee',
  etv: 'Estimated Tax Value',
  pillarProfit: 'Profit Breakdown',
  pillarCost: 'Item Cost & Sourcing',
  pillarFloors: 'Break-Even & Target Margin'
});

export const PLAIN_ENGLISH_TOOLTIPS = Object.freeze({
  blendedRoi: 'Total net profit divided by total item cost of sold items.',
  pipeline: 'Automated background updates for listings, orders, checks, and alerts.',
  breakEvenFloor: 'Lowest sale price that covers your item cost, shipping, and selling fees with $0 profit (or your manual floor override if set).',
  targetMarginFloor: 'Lowest sale price that hits your target profit margin after fees and shipping.',
  feeDrift: 'Recorded sale fees differ from actual eBay final value or ad fees.',
  parityDrift: 'Outpost photo count, cover image, or set differs from the live eBay listing.',
  subrequests: 'External network checks used during this sync run (budget-limited).',
  liquidation: 'Listed items older than 90 days flagged for deeper markdown review.',
  qualityScore: 'Listing completeness score out of 100 for Listed and Available items.',
  floorMargin: 'Shows your break-even price alongside estimated net profit after fees and shipping.',
  cogs: 'Total landed cost including purchase price, tax, shipping, and add-ons.',
  photoLinkChecks: 'Checks whether saved photo URLs load and match your live eBay listing.',
  photoCountGaps: 'Active items with 0 photos or fewer than 4 photos attached.',
  fvf: 'Final Value Fee charged by eBay as a percentage of total buyer payment (item + buyer shipping), plus the flat per-order fee.',
  etv: 'Amazon Vine reportable value (ETV) used to estimate your tax cost basis on Vine items.',
  pillarProfit: 'Step-by-step math from listing price to take-home profit after eBay fee, shipping, and item cost.',
  pillarCost: 'Total landed item cost including purchase price, prorated tax/shipping/discounts, and add-ons.',
  pillarFloors: 'Compares Break-Even Price ($0 profit, matching computePricingFloors) with Target Margin Price (meets your margin goal).'
});

/**
 * Formats a 0-100 listing completeness score in plain English.
 * @param {number|string|null|undefined} score
 * @returns {string}
 */
export function formatQualityScore(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return `${PLAIN_ENGLISH_LABELS.qualityPrefix} --`;
  return `${PLAIN_ENGLISH_LABELS.qualityPrefix} ${Math.round(n)}`;
}

/**
 * Formats a network check count without exposing worker jargon.
 * @param {number|string|null|undefined} used
 * @param {number|string|null|undefined} limit
 * @returns {string}
 */
export function formatChecksUsed(used, limit) {
  const u = Number(used ?? 0);
  if (limit == null || limit === '') {
    return `${u} ${PLAIN_ENGLISH_LABELS.checksUsed}`;
  }
  return `${u}/${Number(limit)} ${PLAIN_ENGLISH_LABELS.checksUsed}`;
}
