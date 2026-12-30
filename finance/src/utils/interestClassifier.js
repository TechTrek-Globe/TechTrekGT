/**
 * Schema V11 pure Interest vs Other classification.
 * Dependency-free (imports only formatters.js) so it can be shared by:
 *   - src/migrations/budgetMigrations.js (migratePureInterestEntries)
 *   - functions/api/muse/ledgerMath.js (MUSE API classification)
 * Guarantees zero drift between UI migration and API classification.
 */
import { parseMoney, round2 } from './formatters.js';

export const PURE_INTEREST_DESC = ['interest', 'interest credit', 'interest earned', 'interest paid'];

/**
 * Strict full-string match (trimmed, case-insensitive) against the pure
 * Interest descriptions. Never matches `|`-merged or extended descriptions.
 * @param {any} desc
 * @returns {boolean}
 */
export function isPureInterestDescription(desc) {
  if (typeof desc !== 'string') return false;
  const normalized = desc.trim().toLowerCase();
  return normalized === 'interest' || normalized === 'interest credit' || normalized === 'interest earned' || normalized === 'interest paid';
}

/**
 * Classifies a single dailyMatrix entry amount into Interest vs Other in integer cents.
 * Pure Interest routes to Reg; everything else stays Other (routes to Extra, Reg fallback).
 *
 * @param {object} opts
 * @param {any} opts.description - the `other_desc` value (the V11 classification key)
 * @param {any} opts.amountCents - the entry amount in integer cents (from other_amount)
 * @param {number} [opts.existingInterestCents=0] - pre-existing interest_amount in cents to combine
 * @returns {{ isInterest: boolean, interestCents: number, otherCents: number }}
 */
export function classifyInterestVsOther({ description, amountCents = 0, existingInterestCents = 0 } = {}) {
  const amt = Math.round(Number(amountCents) || 0);
  const existing = Math.round(Number(existingInterestCents) || 0);
  if (isPureInterestDescription(description)) {
    return { isInterest: true, interestCents: existing + amt, otherCents: 0 };
  }
  return { isInterest: false, interestCents: existing, otherCents: amt };
}

/** Converts a dollar (or dollar-string) value to integer cents via round2. */
export function dollarsToCents(val) {
  return Math.round(round2(parseMoney(val, 0)) * 100);
}

/** Converts integer cents back to a 2-decimal dollar float via round2. */
export function centsToDollars(cents) {
  return round2((Number(cents) || 0) / 100);
}
