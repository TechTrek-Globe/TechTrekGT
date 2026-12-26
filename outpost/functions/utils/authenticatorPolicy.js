/**
 * authenticatorPolicy.js - Shared policy for numbered vs non-numbered COA providers.
 * Pure ESM (zero Node-only or DOM imports) so Workers, React UI, and tests share it.
 */

import { normalizeAuthenticatorForSnapshot } from './syncSnapshot.js';

export const UNCERTIFIED_AUTH_SET = new Set([
  '',
  'none',
  'raw',
  'uncertified',
  'n/a',
  'na',
  'unlabeled',
  'other'
]);

export const NON_NUMBERED_AUTH_SET = new Set([
  'cojo',
  'in-person coa',
  'store coa',
  'promoter coa',
  'gallery coa'
]);

function cleanRawAuthenticator(rawAuth) {
  return String(rawAuth || '').replace(/#.*$/, '').trim();
}

export function isUncertifiedAuthenticator(rawAuth) {
  const cleaned = cleanRawAuthenticator(rawAuth);
  if (!cleaned) return true;
  return UNCERTIFIED_AUTH_SET.has(cleaned.toLowerCase());
}

export function isNonNumberedAuthenticator(rawAuth) {
  const cleaned = cleanRawAuthenticator(rawAuth);
  if (!cleaned) return false;
  if (UNCERTIFIED_AUTH_SET.has(cleaned.toLowerCase())) return false;
  const canonical = normalizeAuthenticatorForSnapshot(cleaned) || cleaned;
  return NON_NUMBERED_AUTH_SET.has(canonical.toLowerCase());
}

/**
 * Returns normalized policy metadata for an authenticator string.
 * @param {string} rawAuth
 * @returns {{
 *   canonical: string,
 *   isUncertified: boolean,
 *   isNonNumbered: boolean,
 *   requiresCertNumber: boolean,
 *   supportsOnlineLookup: boolean
 * }}
 */
export function getAuthenticatorPolicy(rawAuth) {
  const cleaned = cleanRawAuthenticator(rawAuth);
  if (!cleaned || UNCERTIFIED_AUTH_SET.has(cleaned.toLowerCase())) {
    return {
      canonical: cleaned,
      isUncertified: true,
      isNonNumbered: false,
      requiresCertNumber: false,
      supportsOnlineLookup: false
    };
  }
  const canonical = normalizeAuthenticatorForSnapshot(cleaned) || cleaned;
  const isNonNumbered = NON_NUMBERED_AUTH_SET.has(canonical.toLowerCase());
  return {
    canonical,
    isUncertified: false,
    isNonNumbered,
    requiresCertNumber: !isNonNumbered,
    supportsOnlineLookup: !isNonNumbered
  };
}
