/**
 * Per-account automatic Interest scheduling, accrual period calculation,
 * average-daily-balance actual/365 estimation, and actual override matching.
 *
 * Accrual period convention:
 *   Day after the prior scheduled credit date through the current scheduled credit date (inclusive).
 *   Example (Mortgage nominal 15th, prior biz day): Dec 2026 period is 2026-11-14 to 2026-12-15 (32 days).
 *   Example (HOA last biz day): Dec 2026 period is 2026-12-01 to 2026-12-31 (31 days).
 *
 * Balance basis:
 *   'ledger_total_end': Daily Ledger total ending balance (Reg + Extra), using locked actual balances
 *   for past dates and projected balances for future dates. On the credit date itself, the pre-interest
 *   ending balance is used so calculation is never circular.
 *
 * Rounding:
 *   'half_up': Nearest cent, rounding exact half-cents away from zero.
 */

import {
  formatLocalIso,
  parseLocalIso,
  diffCalendarDays,
  adjustToBusinessDay,
  normalizeBusinessDayAdjustment,
  formatBusinessDayAdjustment
} from './businessDays.js';
import { round2, parseMoney } from './formatters.js';

export const DEFAULT_INTEREST_ALIASES = ['Interest Paid', 'Interest Earned', 'Interest Credit'];

export const DEFAULT_INTEREST_SETTINGS = {
  enabled: false,
  apyPercent: 0,
  scheduleType: 'last_business_day',
  nominalDay: 'last',
  businessDayAdjustment: 'preceding_friday',
  rateBasis: 'apy_daily_compound',
  accrualResetMode: 'actual_or_scheduled',
  balanceBasis: 'ledger_total_end',
  roundingMode: 'half_up',
  actualMatchWindowDays: 10
};

/**
 * Returns default interest settings for a given account based on its name/id.
 * Used during migration V12/V13 and fallback resolution when `account.interestSettings` is absent.
 * @param {Object} account
 * @returns {Object}
 */
export function getDefaultInterestSettingsForAccount(account) {
  const nameLower = String(account?.name || '').toLowerCase();
  const idLower = String(account?.id || '').toLowerCase();

  if (nameLower.includes('mortgage') || idLower.includes('mortgage')) {
    return {
      enabled: true,
      apyPercent: 0.01,
      scheduleType: 'monthly_day',
      nominalDay: 15,
      businessDayAdjustment: 'preceding_friday',
      rateBasis: 'apy_daily_compound',
      accrualResetMode: 'actual_or_scheduled',
      balanceBasis: 'ledger_total_end',
      roundingMode: 'half_up',
      actualMatchWindowDays: 10
    };
  }

  if (nameLower.includes('hoa') || idLower.includes('hoa')) {
    return {
      enabled: true,
      apyPercent: 0.01,
      scheduleType: 'last_business_day',
      nominalDay: 'last',
      businessDayAdjustment: 'preceding_friday',
      rateBasis: 'apy_daily_compound',
      accrualResetMode: 'actual_or_scheduled',
      balanceBasis: 'ledger_total_end',
      roundingMode: 'half_up',
      actualMatchWindowDays: 10
    };
  }

  return { ...DEFAULT_INTEREST_SETTINGS };
}

/**
 * Resolves effective normalized interest settings for an account without mutating it.
 * @param {Object} account
 * @returns {Object}
 */
export function resolveAccountInterestConfig(account) {
  const raw = account?.interestSettings;
  if (!raw || typeof raw !== 'object') {
    const defaults = getDefaultInterestSettingsForAccount(account);
    // Opt-in at runtime: accounts without explicit interestSettings remain disabled until
    // migrated (V12) or enabled in Settings, preventing silent shifts on legacy fixtures/tests.
    return {
      ...defaults,
      enabled: false,
      apyPercent: 0
    };
  }

  const defaults = getDefaultInterestSettingsForAccount(account);
  const scheduleType = raw.scheduleType === 'monthly_day' ? 'monthly_day' : (
    raw.scheduleType === 'last_business_day' ? 'last_business_day' : defaults.scheduleType
  );
  const rawNominal = raw.nominalDay ?? defaults.nominalDay;
  const nominalDay = (scheduleType === 'last_business_day' || String(rawNominal).toLowerCase() === 'last')
    ? 'last'
    : Math.min(31, Math.max(1, parseInt(rawNominal, 10) || 15));

  const apyNum = Number(raw.apyPercent);
  const apyPercent = Number.isFinite(apyNum) && apyNum >= 0 ? apyNum : 0;

  const matchWindowRaw = parseInt(raw.actualMatchWindowDays, 10);
  const actualMatchWindowDays = Number.isFinite(matchWindowRaw) && matchWindowRaw >= 0 && matchWindowRaw <= 20
    ? matchWindowRaw
    : 10;

  const rateBasis = raw.rateBasis === 'apr_linear' ? 'apr_linear' : 'apy_daily_compound';
  const accrualResetMode = raw.accrualResetMode === 'scheduled' ? 'scheduled' : 'actual_or_scheduled';

  return {
    enabled: Boolean(raw.enabled),
    apyPercent,
    scheduleType,
    nominalDay,
    businessDayAdjustment: normalizeBusinessDayAdjustment(raw.businessDayAdjustment || defaults.businessDayAdjustment),
    rateBasis,
    accrualResetMode,
    balanceBasis: raw.balanceBasis === 'ledger_total_end' ? 'ledger_total_end' : 'ledger_total_end',
    roundingMode: raw.roundingMode === 'half_up' ? 'half_up' : 'half_up',
    actualMatchWindowDays
  };
}

/**
 * Half-up rounding to 2 decimal places (nearest cent).
 * Eliminates -0 and binary float boundary misses such as 1.005 * 100 = 100.49999999999999.
 * @param {number} val
 * @returns {number}
 */
export function roundHalfUp2(val) {
  if (!Number.isFinite(val) || val === 0) return 0;
  const sign = val < 0 ? -1 : 1;
  const absCents = Math.floor(Math.abs(val) * 100 + 0.5 + 1e-12);
  const out = sign * (absCents / 100);
  return Object.is(out, -0) ? 0 : out;
}

/**
 * Formats an account's interest schedule in plain words.
 * @param {Object} config
 * @returns {string}
 */
export function describeInterestSchedule(config) {
  if (!config || !config.enabled) {
    return 'Auto-interest disabled';
  }
  if (config.scheduleType === 'last_business_day' || config.nominalDay === 'last') {
    const mode = normalizeBusinessDayAdjustment(config.businessDayAdjustment || 'prior');
    if (mode === 'none') return 'Last calendar day of month';
    if (mode === 'preceding_friday') return 'Last day of month (preceding Friday)';
    if (mode === 'next') return 'Last day of month (next business day)';
    return 'Last business day of month';
  }
  const day = parseInt(config.nominalDay, 10) || 15;
  const suffix = getOrdinalSuffix(day);
  const adj = formatBusinessDayAdjustment(config.businessDayAdjustment);
  if (config.businessDayAdjustment === 'none') {
    return `Monthly nominal ${day}${suffix}`;
  }
  return `Monthly nominal ${day}${suffix} (${adj})`;
}

function getOrdinalSuffix(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return 'th';
  switch (n % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}

/**
 * Returns the scheduled interest credit Date for a given year and 0-indexed month.
 * @param {Object} config
 * @param {number} year
 * @param {number} month - 0-indexed (0 = Jan, 11 = Dec)
 * @returns {Date}
 */
export function getInterestCreditDateForMonth(config, year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  if (!config || config.scheduleType === 'last_business_day' || config.nominalDay === 'last') {
    const adjustment = config?.businessDayAdjustment || 'prior';
    return adjustToBusinessDay(new Date(year, month, daysInMonth), adjustment);
  }
  const targetDay = Math.min(Math.max(1, parseInt(config.nominalDay, 10) || 15), daysInMonth);
  const adjustment = config.businessDayAdjustment || 'prior';
  return adjustToBusinessDay(new Date(year, month, targetDay), adjustment);
}

/**
 * Returns the accrual period `{ startIso, endIso, days, priorCreditIso }` for a given scheduled credit month.
 * Period is the day after the prior credit date (actual posting date when lookup context is supplied
 * and `accrualResetMode !== 'scheduled'`, otherwise scheduled prior credit date) through the current credit date (inclusive).
 * @param {Object} config
 * @param {number} year
 * @param {number} month - 0-indexed
 * @param {Object} [options]
 * @returns {{ startIso: string, endIso: string, days: number, priorCreditIso: string }}
 */
export function getInterestAccrualPeriodForMonth(config, year, month, options = {}) {
  const prevMonthDate = new Date(year, month - 1, 1);
  const priorScheduled = getInterestCreditDateForMonth(config, prevMonthDate.getFullYear(), prevMonthDate.getMonth());
  const currentCredit = getInterestCreditDateForMonth(config, year, month);

  const priorScheduledIso = formatLocalIso(priorScheduled);
  const endIso = formatLocalIso(currentCredit);

  let priorAnchorIso = priorScheduledIso;
  let priorAnchorDate = priorScheduled;

  if (options && config?.accrualResetMode !== 'scheduled') {
    let matchedDate = options.priorActualMatch?.hasActual && !options.priorActualMatch?.isSuppressedZero
      ? options.priorActualMatch.matchedDate
      : null;

    if (!matchedDate && options.accountId && (options.dailyMatrix || options.transactions || options.accountInterestTxns)) {
      const priorMatch = findActualInterestInWindow({
        accountId: options.accountId,
        creditIso: priorScheduledIso,
        dailyMatrix: options.dailyMatrix || {},
        transactions: options.transactions || [],
        windowDays: config?.actualMatchWindowDays ?? 10,
        accountInterestTxns: options.accountInterestTxns || null
      });
      if (priorMatch.hasActual && !priorMatch.isSuppressedZero && priorMatch.matchedDate) {
        matchedDate = priorMatch.matchedDate;
      }
    }

    if (matchedDate && matchedDate < endIso) {
      const parsedMatch = parseLocalIso(matchedDate);
      if (parsedMatch) {
        priorAnchorIso = matchedDate;
        priorAnchorDate = parsedMatch;
      }
    }
  }

  const periodStart = new Date(priorAnchorDate.getFullYear(), priorAnchorDate.getMonth(), priorAnchorDate.getDate() + 1);
  const startIso = formatLocalIso(periodStart);
  const rawDays = Math.max(0, diffCalendarDays(startIso, endIso) + 1);
  const days = Math.min(65, rawDays);

  return { startIso, endIso, days, priorCreditIso: priorAnchorIso };
}

/**
 * Computes estimated interest for an accrual period using actual/365 and half-up cent rounding.
 * Supports `apy_daily_compound` (default) and `apr_linear`.
 * Deposit APY produces $0.00 on zero or negative average daily balances.
 * Manual or imported negative interest entries remain supported separately as signed charges.
 *
 * @param {Object} params
 * @param {number} params.avgDailyBalance
 * @param {number} params.apyPercent - e.g. 0.01 for 0.01% APY
 * @param {number} params.accrualDays - actual calendar days in accrual period
 * @param {string} [params.roundingMode='half_up']
 * @param {string} [params.rateBasis='apy_daily_compound']
 * @returns {number}
 */
export function computeEstimatedInterest({
  avgDailyBalance = 0,
  apyPercent = 0,
  accrualDays = 0,
  roundingMode = 'half_up',
  rateBasis = 'apy_daily_compound'
} = {}) {
  const bal = Number(avgDailyBalance);
  const apy = Number(apyPercent);
  const days = Number(accrualDays);

  if (!Number.isFinite(bal) || !Number.isFinite(apy) || !Number.isFinite(days)) return 0;
  if (bal <= 0 || apy <= 0 || days <= 0) return 0;

  const r = apy / 100;
  const raw = rateBasis === 'apr_linear'
    ? bal * r * (days / 365)
    : bal * (Math.pow(1 + r, days / 365) - 1);
  if (roundingMode === 'half_up') {
    return roundHalfUp2(raw);
  }
  return round2(raw);
}

/**
 * Computes the average daily balance over `[startIso, endIso]` from a Map/object of `isoDate -> totalEnd`.
 * Uses `currentDayPreInterestBalance` for `endIso` to prevent circularity.
 * Falls back to `fallbackBalance` for dates before `balanceMap` starts (e.g. account start).
 *
 * @param {Object} params
 * @param {string} params.startIso
 * @param {string} params.endIso
 * @param {Map<string, number>} params.balanceHistory
 * @param {number} params.currentDayPreInterestBalance
 * @param {number} [params.fallbackBalance=0]
 * @returns {{ avgDailyBalance: number, days: number }}
 */
export function computeAverageDailyBalance({
  startIso,
  endIso,
  balanceHistory,
  currentDayPreInterestBalance = 0,
  fallbackBalance = 0
} = {}) {
  const start = parseLocalIso(startIso);
  const end = parseLocalIso(endIso);
  if (!start || !end || start > end) {
    return { avgDailyBalance: 0, days: 0 };
  }

  let sum = 0;
  let count = 0;
  let lastKnown = Number.isFinite(fallbackBalance) ? fallbackBalance : 0;
  const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());

  while (cur <= end && count < 65) {
    const iso = formatLocalIso(cur);
    let dayBal;
    if (iso === endIso) {
      dayBal = Number.isFinite(currentDayPreInterestBalance) ? currentDayPreInterestBalance : lastKnown;
    } else if (balanceHistory && balanceHistory.has(iso)) {
      dayBal = balanceHistory.get(iso);
      lastKnown = dayBal;
    } else {
      dayBal = lastKnown;
    }
    sum += Number.isFinite(dayBal) ? dayBal : 0;
    count += 1;
    cur.setDate(cur.getDate() + 1);
  }

  const avgDailyBalance = count > 0 ? sum / count : 0;
  return { avgDailyBalance, days: count };
}

function isInterestTransactionRecord(tx) {
  if (!tx || tx.status === 'voided') return false;
  const desc = String(tx.description || '').toLowerCase();
  const notes = String(tx.notes || '').toLowerCase();
  const cat = String(tx.category || '').toLowerCase();
  return desc.includes('interest') || notes.includes('interest') || cat.includes('interest');
}

/**
 * Checks whether an actual/manual interest entry exists for `accountId` within
 * `+/- windowDays` calendar days of `creditIso` (or explicitly set to 0 on `creditIso`).
 *
 * @param {Object} params
 * @param {string} params.accountId
 * @param {string} params.creditIso - YYYY-MM-DD
 * @param {Object} [params.dailyMatrix={}]
 * @param {Array} [params.transactions=[]]
 * @param {number} [params.windowDays=10]
 * @returns {{ hasActual: boolean, matchedDate: string|null, amount: number|null, isSuppressedZero: boolean }}
 */
export function findActualInterestInWindow({
  accountId,
  creditIso,
  dailyMatrix = {},
  transactions = [],
  windowDays = 10,
  accountInterestTxns = null
} = {}) {
  if (!accountId || !creditIso) {
    return { hasActual: false, matchedDate: null, amount: null, isSuppressedZero: false };
  }
  const center = parseLocalIso(creditIso);
  if (!center) {
    return { hasActual: false, matchedDate: null, amount: null, isSuppressedZero: false };
  }

  const maxDist = Number.isFinite(windowDays) ? windowDays : 10;
  const centerMonth = creditIso.slice(0, 7);
  const centerDay = parseInt(creditIso.slice(8, 10), 10);

  // Explicit 0 on the exact scheduled credit date suppresses auto-estimation
  const exactKey = `${accountId}_${centerMonth}_${centerDay}_interest_amount`;
  const exactRaw = dailyMatrix[exactKey];
  if (exactRaw !== undefined && exactRaw !== null && exactRaw !== '') {
    const exactNum = round2(parseMoney(exactRaw, 0));
    if (exactNum === 0) {
      return { hasActual: true, matchedDate: creditIso, amount: 0, isSuppressedZero: true };
    }
    return { hasActual: true, matchedDate: creditIso, amount: exactNum, isSuppressedZero: false };
  }

  // Scan dailyMatrix within +/- windowDays
  for (let offset = -maxDist; offset <= maxDist; offset += 1) {
    if (offset === 0) continue;
    const probe = new Date(center.getFullYear(), center.getMonth(), center.getDate() + offset);
    const iso = formatLocalIso(probe);
    const mKey = iso.slice(0, 7);
    const d = probe.getDate();
    const val = dailyMatrix[`${accountId}_${mKey}_${d}_interest_amount`];
    if (val !== undefined && val !== null && val !== '') {
      const num = round2(parseMoney(val, 0));
      if (num !== 0) {
        return { hasActual: true, matchedDate: iso, amount: num, isSuppressedZero: false };
      }
    }
  }

  // Scan active transactions tagged/described as interest within +/- windowDays
  const txSource = Array.isArray(accountInterestTxns) ? accountInterestTxns : transactions;
  if (Array.isArray(txSource)) {
    for (const tx of txSource) {
      if (!accountInterestTxns) {
        if (!isInterestTransactionRecord(tx)) continue;
        if (tx.accountId && tx.accountId !== accountId) continue;
      }
      if (!tx || !tx.date) continue;
      const dist = Math.abs(diffCalendarDays(creditIso, tx.date));
      if (dist <= maxDist) {
        const num = round2(parseMoney(tx.amount, 0));
        if (num !== 0) {
          return { hasActual: true, matchedDate: tx.date, amount: num, isSuppressedZero: false };
        }
      }
    }
  }

  return { hasActual: false, matchedDate: null, amount: null, isSuppressedZero: false };
}

/**
 * Returns the next scheduled interest credit date on or after `refDate`.
 * @param {Object} config
 * @param {string|Date} [refDate=new Date()]
 * @returns {string|null} ISO YYYY-MM-DD or null if disabled
 */
export function getNextInterestCreditDate(config, refDate = new Date()) {
  if (!config || !config.enabled) return null;
  const ref = parseLocalIso(refDate) || new Date();
  const refIso = formatLocalIso(ref);

  for (let offset = 0; offset <= 3; offset += 1) {
    const candidateMonth = new Date(ref.getFullYear(), ref.getMonth() + offset, 1);
    const creditDate = getInterestCreditDateForMonth(config, candidateMonth.getFullYear(), candidateMonth.getMonth());
    const creditIso = formatLocalIso(creditDate);
    if (creditIso >= refIso) {
      return creditIso;
    }
  }
  return null;
}

/**
 * Computes the year-to-date recorded interest total for an account from dailyMatrix and transactions.
 * Deduplicates by date+amount so imported transactions matching matrix cells are never double counted.
 *
 * @param {Object} params
 * @param {string} params.accountId - specific accountId or 'all'
 * @param {number} params.year
 * @param {Object} [params.dailyMatrix={}]
 * @param {Array} [params.transactions=[]]
 * @param {string|null} [params.asOfIso=null] - inclusive upper bound YYYY-MM-DD
 * @returns {number}
 */
export function getAccountInterestYtd({
  accountId = 'all',
  year,
  dailyMatrix = {},
  transactions = [],
  asOfIso = null
} = {}) {
  const yStr = String(year || new Date().getFullYear());
  const seenDates = new Set();
  let total = 0;

  // 1. Authoritative dailyMatrix interest_amount entries
  if (dailyMatrix && typeof dailyMatrix === 'object') {
    for (const [key, raw] of Object.entries(dailyMatrix)) {
      if (!key.endsWith('_interest_amount')) continue;
      if (raw === undefined || raw === null || raw === '') continue;
      const prefix = key.slice(0, -'_interest_amount'.length);
      const parts = prefix.split('_');
      if (parts.length < 3) continue;
      const dayStr = parts.pop();
      const monthKey = parts.pop();
      const accId = parts.join('_');
      if (accountId !== 'all' && accId !== accountId) continue;
      if (!monthKey.startsWith(`${yStr}-`)) continue;
      const iso = `${monthKey}-${String(dayStr).padStart(2, '0')}`;
      if (asOfIso && iso > asOfIso) continue;
      const num = round2(parseMoney(raw, 0));
      if (num === 0) continue;
      seenDates.add(`${accId}_${iso}`);
      total = round2(total + num);
    }
  }

  // 2. Active interest transactions not already recorded in dailyMatrix on that date
  if (Array.isArray(transactions)) {
    for (const tx of transactions) {
      if (!isInterestTransactionRecord(tx)) continue;
      if (accountId !== 'all' && tx.accountId !== accountId) continue;
      if (!tx.date || !tx.date.startsWith(`${yStr}-`)) continue;
      if (asOfIso && tx.date > asOfIso) continue;
      const dateKey = `${tx.accountId || ''}_${tx.date}`;
      if (seenDates.has(dateKey)) continue;
      const num = round2(parseMoney(tx.amount, 0));
      if (num === 0) continue;
      seenDates.add(dateKey);
      total = round2(total + num);
    }
  }

  return round2(total);
}

/**
 * Resolves a single day's interest amount and status for an account during ledger simulation.
 * Guarantees:
 *   1. Explicit dailyMatrix actuals (including explicit 0) always win and are never overwritten.
 *   2. On scheduled credit dates with no actual in the matching window:
 *      - Unlocked dates project `status: 'estimated'`.
 *      - Locked dates inside the current month project `status: 'unpaid_planned'`.
 *      - Closed past months stay `$0.00` with `status: 'locked_none'` (no retroactive rewrite).
 *
 * @param {Object} params
 * @param {Object} params.account
 * @param {number} params.year
 * @param {number} params.month - 0-indexed
 * @param {number} params.day - 1-indexed
 * @param {Object} [params.dailyMatrix={}]
 * @param {Array} [params.transactions=[]]
 * @param {boolean} [params.isLockedDay=false]
 * @param {string} [params.todayStr]
 * @param {Map<string, number>} [params.balanceHistory]
 * @param {number} [params.currentDayPreInterestBalance=0]
 * @param {number} [params.fallbackBalance=0]
 * @returns {{ amount: number, status: 'actual'|'suppressed'|'estimated'|'unpaid_planned'|'paid_other_day'|'locked_none'|'none', isEstimated: boolean }}
 */
export function resolveAccountInterestForDate({
  account,
  year,
  month,
  day,
  dailyMatrix = {},
  transactions = [],
  isLockedDay = false,
  todayStr = null,
  balanceHistory = null,
  currentDayPreInterestBalance = 0,
  fallbackBalance = 0,
  config: preResolvedConfig = null,
  creditIsoForMonth = null,
  accountInterestTxns = null
} = {}) {
  if (!account || !account.id) {
    return { amount: 0, status: 'none', isEstimated: false };
  }
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const isoDate = `${monthKey}-${String(day).padStart(2, '0')}`;
  const rawCell = dailyMatrix[`${account.id}_${monthKey}_${day}_interest_amount`];

  // Tier 1: Explicit stored/actual interest entry always wins
  if (rawCell !== undefined && rawCell !== null && rawCell !== '') {
    const amt = round2(parseMoney(rawCell, 0));
    return {
      amount: amt,
      status: amt !== 0 ? 'actual' : 'suppressed',
      isEstimated: false
    };
  }

  const config = preResolvedConfig || resolveAccountInterestConfig(account);
  if (!config.enabled || config.apyPercent <= 0) {
    return { amount: 0, status: 'none', isEstimated: false };
  }

  const creditIso = creditIsoForMonth || formatLocalIso(getInterestCreditDateForMonth(config, year, month));
  if (creditIso !== isoDate) {
    return { amount: 0, status: 'none', isEstimated: false };
  }

  // Tier 2: Check if an actual posted elsewhere within matching window (e.g. Dec 21 vs Dec 15)
  const actualMatch = findActualInterestInWindow({
    accountId: account.id,
    creditIso,
    dailyMatrix,
    transactions,
    windowDays: config.actualMatchWindowDays,
    accountInterestTxns
  });
  if (actualMatch.hasActual) {
    return {
      amount: 0,
      status: actualMatch.isSuppressedZero ? 'suppressed' : 'paid_other_day',
      isEstimated: false
    };
  }

  // Tier 3: Decide whether to emit an estimate based on lock state and month
  const resolvedToday = (typeof todayStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayStr))
    ? todayStr
    : formatLocalIso(new Date());
  const todayMonthKey = resolvedToday.slice(0, 7);

  if (isLockedDay && monthKey < todayMonthKey) {
    return { amount: 0, status: 'locked_none', isEstimated: false };
  }

  const period = getInterestAccrualPeriodForMonth(config, year, month, {
    accountId: account.id,
    dailyMatrix,
    transactions,
    accountInterestTxns
  });
  const { avgDailyBalance, days } = computeAverageDailyBalance({
    startIso: period.startIso,
    endIso: period.endIso,
    balanceHistory,
    currentDayPreInterestBalance,
    fallbackBalance
  });
  const estAmt = computeEstimatedInterest({
    avgDailyBalance,
    apyPercent: config.apyPercent,
    accrualDays: days,
    roundingMode: config.roundingMode,
    rateBasis: config.rateBasis
  });

  if (isLockedDay && monthKey === todayMonthKey) {
    return { amount: estAmt, status: 'unpaid_planned', isEstimated: true };
  }
  return { amount: estAmt, status: 'estimated', isEstimated: true };
}
