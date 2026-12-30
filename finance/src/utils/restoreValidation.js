// @ts-nocheck
/**
 * Client-side recursive restore validation (FIN-SEC-12).
 * Rejects prototype-pollution keys (__proto__, constructor, prototype) at every
 * nesting level, caps nesting depth, and rejects non-JSON-safe values before
 * any restored data is applied to React/IndexedDB state.
 */

const MAX_DEPTH = 20;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeKey(key) {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Forbidden property key in backup: ${key}`);
  }
}

function validateValue(value, path, depth) {
  if (depth > MAX_DEPTH) {
    throw new Error(`Backup exceeds maximum nesting depth (${MAX_DEPTH}).`);
  }
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite number at ${path}.`);
    }
    return;
  }
  if (t === 'string' || t === 'boolean') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validateValue(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (t === 'object') {
    for (const key of Object.keys(value)) {
      assertSafeKey(key);
      validateValue(value[key], `${path}.${key}`, depth + 1);
    }
    return;
  }
  throw new Error(`Unsupported value type at ${path}.`);
}

/**
 * Validates a parsed JSON backup payload before state application.
 * Throws on prototype-pollution keys, excessive nesting, or unsupported types.
 * @param {any} data
 * @returns {true}
 */
export function validateRestorePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid backup file format.');
  }
  validateValue(data, 'budget', 0);
  return true;
}
