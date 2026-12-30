/**
 * US Federal Reserve Bank Holiday Calendar & Business-Day Utilities.
 *
 * Holiday source: US Federal Reserve Bank observed holiday schedule (11 holidays):
 *   1. New Year's Day (Jan 1; Sun observed Mon; Sat stays open per Federal Reserve policy)
 *   2. Martin Luther King Jr. Day (3rd Monday of January)
 *   3. Presidents Day / Washington's Birthday (3rd Monday of February)
 *   4. Memorial Day (last Monday of May)
 *   5. Juneteenth National Independence Day (Jun 19; Sun observed Mon; Sat stays open per Federal Reserve policy)
 *   6. Independence Day (Jul 4; Sun observed Mon; Sat stays open per Federal Reserve policy)
 *   7. Labor Day (1st Monday of September)
 *   8. Columbus Day / Indigenous Peoples' Day (2nd Monday of October)
 *   9. Veterans Day (Nov 11; Sun observed Mon; Sat stays open per Federal Reserve policy)
 *  10. Thanksgiving Day (4th Thursday of November)
 *  11. Christmas Day (Dec 25; Sun observed Mon; Sat stays open per Federal Reserve policy)
 *
 * All date operations use local calendar dates (year, month, day) to avoid UTC drift.
 */

const holidayCache = new Map();

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Formats a Date as local YYYY-MM-DD.
 * @param {Date} date
 * @returns {string}
 */
export function formatLocalIso(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Parses a YYYY-MM-DD string (or Date) into a local-midnight Date.
 * @param {string|Date} input
 * @returns {Date|null}
 */
export function parseLocalIso(input) {
  if (!input) return null;
  if (input instanceof Date) {
    if (isNaN(input.getTime())) return null;
    return new Date(input.getFullYear(), input.getMonth(), input.getDate());
  }
  const str = String(input).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const y = parseInt(match[1], 10);
    const m = parseInt(match[2], 10) - 1;
    const d = parseInt(match[3], 10);
    const out = new Date(y, m, d);
    if (!isNaN(out.getTime()) && out.getFullYear() === y && out.getMonth() === m && out.getDate() === d) {
      return out;
    }
    return null;
  }
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

/**
 * Returns the calendar day difference (isoB - isoA) using local midnight dates.
 * @param {string|Date} a
 * @param {string|Date} b
 * @returns {number}
 */
export function diffCalendarDays(a, b) {
  const da = parseLocalIso(a);
  const db = parseLocalIso(b);
  if (!da || !db) return 0;
  const utcA = Date.UTC(da.getFullYear(), da.getMonth(), da.getDate());
  const utcB = Date.UTC(db.getFullYear(), db.getMonth(), db.getDate());
  return Math.round((utcB - utcA) / 86400000);
}

function nthWeekdayOfMonth(year, month, weekday, n) {
  const d = new Date(year, month, 1);
  let count = 0;
  while (d.getMonth() === month) {
    if (d.getDay() === weekday) {
      count += 1;
      if (count === n) return formatLocalIso(d);
    }
    d.setDate(d.getDate() + 1);
  }
  return null;
}

function lastWeekdayOfMonth(year, month, weekday) {
  const d = new Date(year, month + 1, 0);
  while (d.getDay() !== weekday) {
    d.setDate(d.getDate() - 1);
  }
  return formatLocalIso(d);
}

function observedFedHoliday(year, month, day) {
  const d = new Date(year, month, day);
  // Federal Reserve banks observe Sunday holidays on the following Monday;
  // Saturday holidays do not close Federal Reserve banks on Friday.
  if (d.getDay() === 0) {
    d.setDate(d.getDate() + 1);
  }
  return formatLocalIso(d);
}

/**
 * Returns a Set of ISO YYYY-MM-DD strings for the 11 US Federal Reserve bank holidays in `year`.
 * @param {number} year
 * @returns {Set<string>}
 */
export function getUsBankHolidaysForYear(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) return new Set();
  if (holidayCache.has(y)) return holidayCache.get(y);

  const dates = [
    observedFedHoliday(y, 0, 1),     // New Year's Day
    nthWeekdayOfMonth(y, 0, 1, 3),   // Martin Luther King Jr. Day
    nthWeekdayOfMonth(y, 1, 1, 3),   // Presidents Day
    lastWeekdayOfMonth(y, 4, 1),     // Memorial Day
    observedFedHoliday(y, 5, 19),    // Juneteenth
    observedFedHoliday(y, 6, 4),     // Independence Day
    nthWeekdayOfMonth(y, 8, 1, 1),   // Labor Day
    nthWeekdayOfMonth(y, 9, 1, 2),   // Columbus Day
    observedFedHoliday(y, 10, 11),   // Veterans Day
    nthWeekdayOfMonth(y, 10, 4, 4),  // Thanksgiving Day
    observedFedHoliday(y, 11, 25)    // Christmas Day
  ].filter(Boolean);

  const set = new Set(dates);
  holidayCache.set(y, set);
  return set;
}

/**
 * Returns true if the given date is a US Federal Reserve bank holiday.
 * @param {string|Date} dateOrIso
 * @param {Set<string>} [customHolidays]
 * @returns {boolean}
 */
export function isUsBankHoliday(dateOrIso, customHolidays = null) {
  const d = parseLocalIso(dateOrIso);
  if (!d) return false;
  const iso = formatLocalIso(d);
  if (customHolidays && customHolidays.has(iso)) return true;
  return getUsBankHolidaysForYear(d.getFullYear()).has(iso);
}

/**
 * Returns true if the given date is a US banking business day (Mon-Fri, not a bank holiday).
 * @param {string|Date} dateOrIso
 * @param {Set<string>} [customHolidays]
 * @returns {boolean}
 */
export function isBusinessDay(dateOrIso, customHolidays = null) {
  const d = parseLocalIso(dateOrIso);
  if (!d) return false;
  const dow = d.getDay();
  if (dow === 0 || dow === 6) return false;
  return !isUsBankHoliday(d, customHolidays);
}

/**
 * Normalizes business-day adjustment aliases to 'none' | 'prior' | 'next' | 'preceding_friday'.
 * @param {string} adjustment
 * @returns {'none'|'prior'|'next'|'preceding_friday'}
 */
export function normalizeBusinessDayAdjustment(adjustment) {
  const raw = String(adjustment || 'none').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (raw === 'preceding_friday' || raw === 'weekend_prior' || raw === 'friday_prior') {
    return 'preceding_friday';
  }
  if (raw === 'prior' || raw === 'preceding' || raw === 'prior_business_day' || raw === 'previous' || raw === 'prev') {
    return 'prior';
  }
  if (raw === 'next' || raw === 'following' || raw === 'next_business_day') {
    return 'next';
  }
  return 'none';
}

/**
 * Adjusts a date to a business day according to the given rule.
 * @param {string|Date} dateOrIso
 * @param {'none'|'prior'|'next'|'preceding_friday'} [adjustment='none']
 * @param {Set<string>} [customHolidays]
 * @returns {Date}
 */
export function adjustToBusinessDay(dateOrIso, adjustment = 'none', customHolidays = null) {
  const base = parseLocalIso(dateOrIso);
  if (!base) return new Date(NaN);
  const mode = normalizeBusinessDayAdjustment(adjustment);
  if (mode === 'none') return base;

  const out = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  if (mode === 'preceding_friday') {
    let guard = 0;
    while ((out.getDay() === 0 || out.getDay() === 6) && guard < 7) {
      out.setDate(out.getDate() - 1);
      guard += 1;
    }
    return out;
  }

  const step = mode === 'prior' ? -1 : 1;
  let guard = 0;
  while (!isBusinessDay(out, customHolidays) && guard < 15) {
    out.setDate(out.getDate() + step);
    guard += 1;
  }
  return out;
}

/**
 * Shifts a date by `offset` banking business days (negative moves earlier, positive moves later).
 * @param {string|Date} dateOrIso
 * @param {number} [offset=0]
 * @param {Set<string>} [customHolidays]
 * @returns {Date}
 */
export function addBusinessDays(dateOrIso, offset = 0, customHolidays = null) {
  const base = parseLocalIso(dateOrIso);
  if (!base) return new Date(NaN);
  const n = parseInt(offset, 10) || 0;
  if (n === 0) return base;

  const step = n > 0 ? 1 : -1;
  let remaining = Math.abs(n);
  const out = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  let guard = 0;
  while (remaining > 0 && guard < 90) {
    out.setDate(out.getDate() + step);
    if (isBusinessDay(out, customHolidays)) {
      remaining -= 1;
    }
    guard += 1;
  }
  return out;
}

/**
 * Returns a human-readable label for a business-day adjustment rule.
 * @param {string} adjustment
 * @returns {string}
 */
export function formatBusinessDayAdjustment(adjustment) {
  const mode = normalizeBusinessDayAdjustment(adjustment);
  if (mode === 'preceding_friday') return 'preceding Friday (weekend roll)';
  if (mode === 'prior') return 'prior business day';
  if (mode === 'next') return 'next business day';
  return 'no adjustment';
}
