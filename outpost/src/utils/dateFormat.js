/**
 * dateFormat.js - Shared UTC ISO 8601 normalization and America/New_York display formatters.
 * Pure ESM (zero Node-only or browser-only imports): safe in Workers and React UI.
 */

export const DISPLAY_TIMEZONE = 'America/New_York';

/**
 * Normalizes SQLite UTC datetime strings ("YYYY-MM-DD HH:MM:SS") and ISO timestamps
 * into canonical UTC ISO 8601 strings ending with "Z".
 * Leaves date-only strings ("YYYY-MM-DD") untouched when preserveDateOnly is true.
 *
 * @param {string|Date|number|null|undefined} value
 * @param {{ preserveDateOnly?: boolean }} [options]
 * @returns {string|null}
 */
export function toIsoUtc(value, { preserveDateOnly = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return preserveDateOnly ? s : `${s}T00:00:00Z`;
  }
  // SQLite datetime('now'): "YYYY-MM-DD HH:MM:SS" (optionally fractional seconds)
  const sqliteMatch = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
  if (sqliteMatch) {
    return `${sqliteMatch[1]}T${sqliteMatch[2]}Z`;
  }
  const parsed = new Date(s);
  if (!Number.isFinite(parsed.getTime())) return s;
  return parsed.toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * Parses a timestamp into a Date object, treating bare SQLite datetimes as UTC.
 * @param {string|Date|number|null|undefined} value
 * @returns {Date|null}
 */
export function parseUtcDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const iso = toIsoUtc(value, { preserveDateOnly: false });
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Formats a UTC timestamp in America/New_York with explicit timezone label,
 * e.g. "Dec 21, 2026, 9:33 PM EST".
 *
 * @param {string|Date|number|null|undefined} value
 * @param {string} [fallback='-']
 * @returns {string}
 */
export function formatEasternDateTime(value, fallback = '-') {
  const d = parseUtcDate(value);
  if (!d) return fallback;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DISPLAY_TIMEZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  }).format(d);
}

/**
 * Formats a date or timestamp in America/New_York without shifting date-only YYYY-MM-DD values.
 *
 * @param {string|Date|number|null|undefined} value
 * @param {string} [fallback='-']
 * @returns {string}
 */
export function formatEasternDate(value, fallback = '-') {
  if (value === null || value === undefined || value === '') return fallback;
  const s = String(value).trim();
  const dateOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const [, y, m, day] = dateOnly;
    const noonUtc = new Date(Date.UTC(Number(y), Number(m) - 1, Number(day), 12, 0, 0));
    return new Intl.DateTimeFormat('en-US', {
      timeZone: DISPLAY_TIMEZONE,
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    }).format(noonUtc);
  }
  const d = parseUtcDate(value);
  if (!d) return fallback;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DISPLAY_TIMEZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZoneName: 'short'
  }).format(d);
}

/**
 * Formats elapsed time since a UTC timestamp into concise human copy.
 * @param {string|Date|number|null|undefined} value
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function formatRelativeAge(value, nowMs = Date.now()) {
  const d = parseUtcDate(value);
  if (!d) return 'unknown age';
  const diffSec = Math.max(0, Math.floor((nowMs - d.getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ${diffMin % 60}m ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

/**
 * Formats time-only in America/New_York with explicit timezone label,
 * e.g. "9:33 PM EST".
 */
export function formatEasternTime(value, fallback = '-') {
  const d = parseUtcDate(value);
  if (!d) return fallback;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DISPLAY_TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  }).format(d);
}
