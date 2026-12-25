/**
 * Client-side formula preview utilities.
 *
 * T-10: these are now RE-EXPORTS of the server implementations in
 * functions/utils/auction.js, not hand-maintained mirrors. Vite resolves
 * functions/utils/** into the client bundle, so worker and browser execute the
 * SAME function object - there is no second copy to drift. Only presentation
 * helpers (fmt*, roundPrice) remain defined here.
 */

export {
  round2,
  round2Nullable,
  computeItemProration,
  reprorateBatch,
  computePricingFloors,
  computeSaleMetrics,
  daysBetween
} from '../../functions/utils/auction.js';

import { round2 } from '../../functions/utils/auction.js';

export function fmt(n, decimals = 2) {
  if (n === null || n === undefined || n === '' || isNaN(Number(n))) return '--';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function fmtPct(n, decimals = 1) {
  if (n === null || n === undefined || n === '' || isNaN(Number(n))) return '--';
  const val = Number(n) * 100;
  const fixed = val.toFixed(decimals);
  return `${parseFloat(fixed)}%`;
}

export function formatPercent(n, maxDecimals = 2) {
  if (n === null || n === undefined || n === '' || isNaN(Number(n))) return '--';
  const val = Number(n) * 100;
  const fixed = val.toFixed(maxDecimals);
  return `${parseFloat(fixed)}%`;
}

export function fmtCurrency(n) {
  if (n === null || n === undefined || n === '' || isNaN(Number(n))) return '--';
  return `$${fmt(n, 2)}`;
}

export function formatCurrency(n) {
  return fmtCurrency(n);
}

export function roundPrice(val) {
  if (val === null || val === undefined || val === '' || isNaN(Number(val))) return '';
  return round2(val);
}

export function roundToDecimals(val, decimals = 2) {
  if (val === null || val === undefined || val === '' || isNaN(Number(val))) return '';
  const factor = Math.pow(10, decimals);
  return Math.round(Number(val) * factor) / factor;
}

/**
 * Formats a currency value for controlled <input> state with fixed 2 decimal places.
 * Returns '' for empty, null, undefined, or non-numeric values.
 */
export function formatCurrencyInput(val) {
  if (val === null || val === undefined || val === '') return '';
  const num = Number(val);
  if (!Number.isFinite(num)) return '';
  return round2(num).toFixed(2);
}

/**
 * Formats a decimal value (rates, weights, package dimensions) rounded cleanly
 * to at most `decimals` places without leaking IEEE-754 floating-point tails.
 */
export function formatDecimalInput(val, decimals = 2) {
  if (val === null || val === undefined || val === '') return '';
  const num = Number(val);
  if (!Number.isFinite(num)) return '';
  return String(roundToDecimals(num, decimals));
}

/**
 * Guards controlled numeric <input value={...}> props against raw float leakage
 * (e.g. "34.83000183105469" -> "34.83") while preserving in-progress typing states
 * such as "34." or "34.8".
 */
export function sanitizeNumericInputDisplay(val, decimals = 2, fixed = false) {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return fixed ? round2(val).toFixed(decimals) : String(roundToDecimals(val, decimals));
  }
  const text = String(val);
  const trimmed = text.trim();
  const overflowRe = new RegExp(`^-?\\d+\\.\\d{${decimals + 1},}$`);
  if (overflowRe.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return text;
    return fixed ? round2(num).toFixed(decimals) : String(roundToDecimals(num, decimals));
  }
  return text;
}
