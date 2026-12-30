/**
 * Utility functions for calculating and resolving paycheck deposit schedules,
 * target paydays, early deposit offsets, and per-account allocations.
 */
import { round2, parseMoney } from './formatters.js';
import {
  adjustToBusinessDay,
  addBusinessDays,
  formatLocalIso,
  formatBusinessDayAdjustment,
  normalizeBusinessDayAdjustment
} from './businessDays.js';

/**
 * Parses a payday string or number into a target day of month (1 to daysInMonth).
 * Handles numbers (e.g. 15, "15", "15th", "1st"), keywords ("last", "End of Month", "End").
 * @param {string|number} val
 * @param {number} daysInMonth
 * @returns {number|null}
 */
export function parseDayNumber(val, daysInMonth = 31) {
  const maxDays = Number.isFinite(daysInMonth) && daysInMonth > 0 ? daysInMonth : 31;
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return Math.min(Math.max(1, Math.floor(val)), maxDays);
  }
  const str = String(val).toLowerCase().trim();
  if (str.includes('last') || str.includes('end')) {
    return maxDays;
  }
  const match = str.match(/\d+/);
  if (match) {
    const num = parseInt(match[0], 10);
    if (!Number.isFinite(num)) return null;
    return Math.min(Math.max(1, num), maxDays);
  }
  return null;
}

/**
 * Returns the effective due day for a bill in a given month, clamping dueDay
 * (e.g. 29/30/31) to the actual number of days in the month so bills due on
 * the 31st still fire in shorter months like February and April.
 * @param {Object} bill
 * @param {number} year - 4-digit year
 * @param {number} month - 0-indexed month (0 = Jan, 11 = Dec)
 * @returns {number}
 */
export function effectiveDueDay(bill, year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const dueDay = parseInt(bill?.dueDay, 10);
  if (!Number.isFinite(dueDay) || dueDay < 1) return daysInMonth;
  return Math.min(dueDay, daysInMonth);
}

/**
 * Calculates target payday Date objects for a person in a given month.
 * @param {Object} person
 * @param {number} year - 4-digit year
 * @param {number} month - 0-indexed month (0 = Jan, 11 = Dec)
 * @returns {Date[]} Array of target payday Date objects
 */
export function getPersonTargetPayDaysForMonth(person, year, month) {
  if (!person || person.isActive === false) return [];
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const freq = (person.payFrequency || 'bi-weekly').toLowerCase();
  const payDays = [];

  if (freq === 'monthly') {
    const dayNum = parseDayNumber(person.payDay1, daysInMonth) ?? 1;
    payDays.push(new Date(year, month, dayNum));
  } else if (freq === 'semi-monthly' || freq === 'bi-weekly') {
    // C1: If an explicit anchorDate is provided for true bi-weekly cadence,
    // calculate every 14 days from the anchor date (supporting 2 or 3 paychecks per month).
    const rawAnchor = (freq === 'bi-weekly') ? (person.anchorDate || person.payAnchorDate) : null;
    let handledByAnchor = false;
    if (rawAnchor) {
      const anchor = new Date(typeof rawAnchor === 'string' && rawAnchor.length === 10 ? `${rawAnchor}T00:00:00` : rawAnchor);
      if (!isNaN(anchor.getTime())) {
        const anchorMidnight = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime();
        const MS_IN_DAY = 86400000;
        for (let day = 1; day <= daysInMonth; day++) {
          const d = new Date(year, month, day);
          const diffDays = Math.round((d.getTime() - anchorMidnight) / MS_IN_DAY);
          if (diffDays % 14 === 0) {
            payDays.push(d);
          }
        }
        if (payDays.length > 0) {
          handledByAnchor = true;
        }
      }
    }

    if (!handledByAnchor) {
      const d1 = parseDayNumber(person.payDay1, daysInMonth);
      const d2 = parseDayNumber(person.payDay2, daysInMonth);

      if (d1 !== null && d2 !== null) {
        payDays.push(new Date(year, month, d1));
        payDays.push(new Date(year, month, d2));
      } else if (d1 !== null) {
        payDays.push(new Date(year, month, d1));
        const defaultD2 = d1 === 15 ? daysInMonth : Math.min(d1 + 14, daysInMonth);
        payDays.push(new Date(year, month, defaultD2));
      } else {
        payDays.push(new Date(year, month, 15));
        payDays.push(new Date(year, month, daysInMonth));
      }
    }
  } else if (freq === 'weekly') {
    const rawAnchor = person.anchorDate || person.payAnchorDate;
    let handledByAnchor = false;
    if (rawAnchor) {
      const anchor = new Date(typeof rawAnchor === 'string' && rawAnchor.length === 10 ? `${rawAnchor}T00:00:00` : rawAnchor);
      if (!isNaN(anchor.getTime())) {
        const anchorMidnight = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime();
        const MS_IN_DAY = 86400000;
        for (let day = 1; day <= daysInMonth; day++) {
          const d = new Date(year, month, day);
          const diffDays = Math.round((d.getTime() - anchorMidnight) / MS_IN_DAY);
          if (diffDays % 7 === 0) {
            payDays.push(d);
          }
        }
        if (payDays.length > 0) handledByAnchor = true;
      }
    }
    if (!handledByAnchor) {
      const targetWeekday = Number.isInteger(Number(person.payWeekday)) && person.payWeekday !== '' && person.payWeekday !== null && person.payWeekday !== undefined
        ? Math.min(6, Math.max(0, Number(person.payWeekday)))
        : 5;
      for (let day = 1; day <= daysInMonth; day++) {
        const d = new Date(year, month, day);
        if (d.getDay() === targetWeekday) {
          payDays.push(d);
        }
      }
    }
  } else {
    const dayNum = parseDayNumber(person.payDay1, daysInMonth) ?? 1;
    payDays.push(new Date(year, month, dayNum));
  }

  return payDays;
}

/**
 * Calculates actual deposit Date objects for a person taking into account:
 *   1. businessDayAdjustment ('none' | 'prior' | 'next') against US Federal bank holidays
 *   2. postingOffsetBusinessDays (e.g. -1 business day prior to adjusted nominal date)
 *   3. legacy payOffsetDays (calendar days) when postingOffsetBusinessDays is 0/unset
 * @param {Object} person
 * @param {number} year - 4-digit year
 * @param {number} month - 0-indexed month
 * @returns {Date[]} Array of actual deposit Date objects sorted ascending
 */
export function getPersonDepositDatesForMonth(person, year, month) {
  if (!person || person.isActive === false) return [];
  const bizAdj = normalizeBusinessDayAdjustment(person.businessDayAdjustment || 'none');
  const bizOffset = parseInt(person.postingOffsetBusinessDays, 10) || 0;
  const calOffset = parseInt(person.payOffsetDays, 10) || 0;

  const targetDays = [
    ...getPersonTargetPayDaysForMonth(person, year, month - 1),
    ...getPersonTargetPayDaysForMonth(person, year, month),
    ...getPersonTargetPayDaysForMonth(person, year, month + 1)
  ];

  const seenDays = new Set();
  const depositDates = [];

  for (const tDate of targetDays) {
    let depDate = bizAdj !== 'none'
      ? adjustToBusinessDay(tDate, bizAdj)
      : new Date(tDate.getFullYear(), tDate.getMonth(), tDate.getDate());

    if (bizOffset !== 0) {
      depDate = addBusinessDays(depDate, bizOffset);
    } else if (calOffset !== 0) {
      depDate = new Date(depDate.getFullYear(), depDate.getMonth(), depDate.getDate() + calOffset);
    }

    if (depDate.getFullYear() === year && depDate.getMonth() === month) {
      const dayNum = depDate.getDate();
      if (!seenDays.has(dayNum)) {
        seenDays.add(dayNum);
        depositDates.push(depDate);
      }
    }
  }

  depositDates.sort((a, b) => a.getDate() - b.getDate());
  return depositDates;
}

function clampSignedInt(val, min = -10, max = 10, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const trimmed = typeof val === 'string' ? val.trim() : val;
  if (trimmed === '' || trimmed === '-' || trimmed === '+') return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeNominalPayDay(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const str = String(val).trim().toLowerCase();
  if (str.includes('last') || str.includes('end')) return 'last';
  const match = str.match(/\d+/);
  if (!match) return fallback;
  const n = parseInt(match[0], 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(31, n);
}

/**
 * Single-source-of-truth normalizer for earner schedule fields.
 * Used identically across Earners table, Schedule Editor draft/preview/save,
 * Ledger simulation, and API helpers.
 * @param {Object} person
 * @returns {Object}
 */
export function normalizeEarnerSchedule(person) {
  const src = person && typeof person === 'object' ? person : {};
  const rawFreq = String(src.payFrequency || 'bi-weekly').toLowerCase().trim();
  const payFrequency = (rawFreq === 'weekly' || rawFreq === 'bi-weekly' || rawFreq === 'semi-monthly' || rawFreq === 'monthly')
    ? rawFreq
    : 'bi-weekly';
  const rawWeekday = Number(src.payWeekday);
  const payWeekday = (src.payWeekday !== '' && src.payWeekday !== null && src.payWeekday !== undefined && Number.isInteger(rawWeekday))
    ? Math.min(6, Math.max(0, rawWeekday))
    : 5;

  return {
    payFrequency,
    payDay1: normalizeNominalPayDay(src.payDay1, payFrequency === 'monthly' ? 1 : 15),
    payDay2: normalizeNominalPayDay(src.payDay2, 'last'),
    anchorDate: String(src.anchorDate || src.payAnchorDate || '').trim(),
    payWeekday,
    businessDayAdjustment: normalizeBusinessDayAdjustment(src.businessDayAdjustment || 'none'),
    postingOffsetBusinessDays: clampSignedInt(src.postingOffsetBusinessDays, -10, 10, 0),
    payOffsetDays: clampSignedInt(src.payOffsetDays, -10, 10, 0),
    isActive: src.isActive !== false
  };
}

/**
 * Resolves an earner's normalized schedule, active offset mode, label, and next dates
 * using a single explicit local ISO reference date.
 * @param {Object} person
 * @param {{ refIso?: string|null, count?: number }} [options]
 * @returns {{ schedule: Object, description: string, offsetMode: 'business'|'calendar'|'none', nextDate: string|null, nextOccurrences: string[] }}
 */
export function resolveEarnerScheduleDates(person, { refIso = null, count = 6 } = {}) {
  const schedule = normalizeEarnerSchedule(person);
  const resolvedRefIso = (typeof refIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(refIso))
    ? refIso
    : formatLocalIso(new Date());
  const nextOccurrences = getPersonNextOccurrences(schedule, resolvedRefIso, count);
  const offsetMode = schedule.postingOffsetBusinessDays !== 0
    ? 'business'
    : (schedule.payOffsetDays !== 0 ? 'calendar' : 'none');

  return {
    schedule,
    description: describeEarnerSchedule(schedule),
    offsetMode,
    nextDate: nextOccurrences[0] || null,
    nextOccurrences
  };
}

/**
 * Returns the next `count` deposit occurrence ISO dates (YYYY-MM-DD) on or after `refDate`.
 * @param {Object} person
 * @param {string|Date} [refDate=new Date()]
 * @param {number} [count=6]
 * @returns {string[]}
 */
export function getPersonNextOccurrences(person, refDate = new Date(), count = 6) {
  if (!person || person.isActive === false || count <= 0) return [];
  const ref = (refDate instanceof Date)
    ? new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate())
    : new Date(`${String(refDate).slice(0, 10)}T00:00:00`);
  if (isNaN(ref.getTime())) return [];
  const refIso = formatLocalIso(ref);

  const out = [];
  const seen = new Set();
  for (let mOff = 0; mOff <= 18 && out.length < count; mOff++) {
    const cursor = new Date(ref.getFullYear(), ref.getMonth() + mOff, 1);
    const dates = getPersonDepositDatesForMonth(person, cursor.getFullYear(), cursor.getMonth());
    for (const d of dates) {
      const iso = formatLocalIso(d);
      if (iso >= refIso && !seen.has(iso)) {
        seen.add(iso);
        out.push(iso);
        if (out.length >= count) break;
      }
    }
  }
  return out;
}

function formatNominalDayLabel(val) {
  if (val === undefined || val === null || val === '') return '15th';
  const s = String(val).trim().toLowerCase();
  if (s.includes('last') || s.includes('end')) return 'Month-End';
  const n = parseInt(s, 10);
  if (!Number.isFinite(n)) return String(val);
  const mod100 = n % 100;
  let suf = 'th';
  if (mod100 < 11 || mod100 > 13) {
    if (n % 10 === 1) suf = 'st';
    else if (n % 10 === 2) suf = 'nd';
    else if (n % 10 === 3) suf = 'rd';
  }
  return `${n}${suf}`;
}

/**
 * Formats an earner's deposit schedule into concise plain English.
 * @param {Object} person
 * @returns {string}
 */
export function describeEarnerSchedule(person) {
  if (!person) return 'Unscheduled';
  if (person.isActive === false) return 'Inactive';
  const freq = String(person.payFrequency || 'bi-weekly').toLowerCase();
  const parts = [];

  if (freq === 'semi-monthly') {
    parts.push(`Semi-Monthly (${formatNominalDayLabel(person.payDay1 || 15)} & ${formatNominalDayLabel(person.payDay2 || 'last')})`);
  } else if (freq === 'bi-weekly') {
    const anchor = person.anchorDate || person.payAnchorDate;
    parts.push(anchor ? `Bi-Weekly (anchor ${anchor})` : 'Bi-Weekly');
  } else if (freq === 'weekly') {
    const anchor = person.anchorDate || person.payAnchorDate;
    parts.push(anchor ? `Weekly (anchor ${anchor})` : 'Weekly');
  } else if (freq === 'monthly') {
    parts.push(`Monthly (${formatNominalDayLabel(person.payDay1 || 1)})`);
  } else {
    parts.push(person.payFrequency || 'Scheduled');
  }

  const adj = normalizeBusinessDayAdjustment(person.businessDayAdjustment || 'none');
  if (adj !== 'none') {
    parts.push(formatBusinessDayAdjustment(adj));
  }
  const bizOffset = parseInt(person.postingOffsetBusinessDays, 10) || 0;
  if (bizOffset !== 0) {
    parts.push(`${bizOffset > 0 ? '+' : ''}${bizOffset} biz day${Math.abs(bizOffset) === 1 ? '' : 's'}`);
  } else {
    const calOffset = parseInt(person.payOffsetDays, 10) || 0;
    if (calOffset !== 0) {
      parts.push(`${calOffset > 0 ? '+' : ''}${calOffset} day${Math.abs(calOffset) === 1 ? '' : 's'}`);
    }
  }

  return parts.join(', ');
}

/**
 * Checks if a specific day in a month is an actual deposit day for a person.
 * @param {Object} person
 * @param {number} year
 * @param {number} month - 0-indexed month
 * @param {number} day - 1-based day of month
 * @returns {boolean}
 */
export function isPersonDepositDay(person, year, month, day) {
  if (!person) return false;
  const depositDates = getPersonDepositDatesForMonth(person, year, month);
  return depositDates.some(d => d.getDate() === day);
}

export const FREQUENCY_ANNUAL_PERIODS = {
  weekly: 52,
  'bi-weekly': 26,
  biweekly: 26,
  'semi-monthly': 24,
  semimonthly: 24,
  monthly: 12,
  annual: 1,
  annually: 1
};

/**
 * Converts any amount and frequency into an annualized total.
 * @param {number|string} amount
 * @param {string} frequency - weekly | bi-weekly | semi-monthly | monthly | annual
 * @returns {number}
 */
export function getAnnualAmount(amount, frequency) {
  const norm = String(frequency || 'monthly').toLowerCase().replace(/_/g, '-');
  const periods = FREQUENCY_ANNUAL_PERIODS[norm] ?? 12;
  const cleanAmt = parseMoney(amount, 0);
  return round2(cleanAmt * periods);
}

/**
 * Normalizes any goal or recurring amount to a standard monthly figure.
 * @param {number|string} amount
 * @param {string} frequency
 * @returns {number}
 */
export function getMonthlyAmount(amount, frequency) {
  return round2(getAnnualAmount(amount, frequency) / 12);
}

/**
 * Converts a goal amount to match the exact paycheck frequency of a contributor.
 * @param {number|string} goalAmount
 * @param {string} goalFrequency
 * @param {string} contributorPayFrequency
 * @returns {number}
 */
export function getAmountPerPaycheck(goalAmount, goalFrequency, contributorPayFrequency) {
  const annual = getAnnualAmount(goalAmount, goalFrequency);
  const normPayFreq = String(contributorPayFrequency || 'semi-monthly').toLowerCase().replace(/_/g, '-');
  let payPeriods = FREQUENCY_ANNUAL_PERIODS[normPayFreq] ?? 24;
  if (normPayFreq === 'bi-weekly' || normPayFreq === 'biweekly') {
    payPeriods = 24;
  } else if (normPayFreq === 'weekly') {
    payPeriods = 48;
  }
  return round2(annual / payPeriods);
}

// Baseline monthly display periods - bi-weekly treated as 2 paychecks/mo, weekly as 4 weeks/mo for budgeting
export const MONTHLY_DISPLAY_PERIODS = {
  'weekly':       4,   // 4 weeks/mo (baseline - any 5th week is overflow)
  'bi-weekly':    2,   // 2 paychecks/mo (baseline - any 3rd paycheck is overflow)
  'biweekly':     2,
  'semi-monthly': 2,   // exactly 2/mo
  'semimonthly':  2,
  'monthly':      1,   // exactly 1/mo
  'annual':       1/12 // amortized
};

/**
 * Returns the canonical baseline budgeting periods per month for a pay frequency.
 * Bi-weekly = 2, semi-monthly = 2, weekly = 4, monthly = 1.
 * @param {string} frequency
 * @returns {number}
 */
export function getBaselinePeriodsPerMonth(frequency) {
  const norm = String(frequency || 'monthly').toLowerCase().replace(/_/g, '-');
  return MONTHLY_DISPLAY_PERIODS[norm] ?? 1;
}

/**
 * Converts a per-paycheck budget amount to its baseline monthly amount using MONTHLY_DISPLAY_PERIODS.
 * @param {number|string} perPayAmount
 * @param {string} frequency
 * @returns {number}
 */
export function toMonthlyBudgetAmount(perPayAmount, frequency) {
  const clean = parseMoney(perPayAmount, 0);
  const periods = getBaselinePeriodsPerMonth(frequency);
  return round2(clean * periods);
}

/**
 * Converts a monthly budget amount to its baseline per-paycheck amount using MONTHLY_DISPLAY_PERIODS.
 * Symmetric inverse of toMonthlyBudgetAmount.
 * @param {number|string} monthlyAmount
 * @param {string} frequency
 * @returns {number}
 */
export function toPerPaycheckBudgetAmount(monthlyAmount, frequency) {
  const clean = parseMoney(monthlyAmount, 0);
  const periods = getBaselinePeriodsPerMonth(frequency);
  return periods > 0 ? round2(clean / periods) : round2(clean);
}

// Exact deposit per paycheck - the canonical value, read directly from goal
export function goalPerPay(goal) {
  return round2(goal?.amountPerPay, 0);
}

// Monthly BASELINE display: bi-weekly = amountPerPay * 2 (not * 26/12), weekly = amountPerPay * 4 (not * 52/12)
// This reflects the household budget reality: plan for 2 bi-weekly paychecks or 4 weekly paychecks per month.
export function goalMonthlyDisplay(goal, contributorPayFrequency) {
  const freq = String(contributorPayFrequency || 'semi-monthly').toLowerCase();
  const multiplier = MONTHLY_DISPLAY_PERIODS[freq] ?? 2;
  return round2(goalPerPay(goal) * multiplier);
}

/**
 * Calculates total expected contributions (monthly, annual, per-paycheck) across all accounts and goals for a contributor.
 * @param {string} contributorId
 * @param {Array} fundingGoals
 * @param {Object} budget
 * @returns {object}
 */
export function calculateDashboardTotalsForContributor(contributorId, fundingGoals = [], budget = null) {
  const people = budget?.people || [];
  const contributor = people.find(p => p.id === contributorId);
  const payFreq = String(contributor?.payFrequency || 'semi-monthly').toLowerCase();
  const personGoals = (fundingGoals || []).filter(g => g.contributorId === contributorId);

  const perPaycheckTotal = personGoals.reduce((sum, g) => round2(sum + goalPerPay(g)), 0);
  const monthlyTotal = personGoals.reduce((sum, g) => round2(sum + goalMonthlyDisplay(g, payFreq)), 0);
  
  const periods = FREQUENCY_ANNUAL_PERIODS[payFreq.replace(/_/g, '-')] ?? 24;
  const annualTotal = round2(perPaycheckTotal * periods);

  return {
    contributorId,
    monthlyTotal: round2(monthlyTotal),
    annualTotal: round2(annualTotal),
    perPaycheckTotal: round2(perPaycheckTotal),
    goals: personGoals
  };
}

/**
 * Generates the specific transaction breakdown per account on deposit days.
 * @param {Object} contributor
 * @param {Date|string} depositDate
 * @param {Array} fundingGoals
 * @param {Object} budget
 * @returns {object}
 */
export function generatePaycheckTransactions(contributor, depositDate, fundingGoals = [], budget = null) {
  if (!contributor) return {};
  const personGoals = (fundingGoals || []).filter(g => g.contributorId === contributor.id);
  const accounts = budget?.accounts || [];

  const accountBreakdown = {};
  accounts.forEach(acc => {
    const accGoals = personGoals.filter(g => g.accountId === acc.id);
    const totalDeposit = round2(getPersonDepositAmountForAccount(contributor, acc.id, budget));
    const billPortionPerPay = round2(getPersonBillPerPaycheckPortionForAccount(contributor, acc.id, budget));
    const surplus = Math.max(0, round2(totalDeposit - billPortionPerPay));

    accountBreakdown[acc.id] = {
      accountId: acc.id,
      accountName: acc.name,
      totalDeposit: round2(totalDeposit),
      billPortion: round2(billPortionPerPay),
      extraSavingsSurplus: round2(surplus),
      goals: accGoals
    };
  });

  return accountBreakdown;
}

/**
 * Resolves the deposit amount for a person for a specific account selection.
 * Supports explicit fundingGoals, explicit accountAllocations, unallocated paycheck remainders, and dynamic bill/savings split fallbacks.
 * @param {Object} person
 * @param {string} selectedAccountId - 'all' or specific account ID
 * @param {Object} [budget] - optional budget context containing accounts, bills, and fundingGoals
 * @returns {number}
 */
export function getPersonDepositAmountForAccount(person, selectedAccountId = 'all', budget = null) {
  if (!person) return 0;
  if (!selectedAccountId || selectedAccountId === 'all') {
    return parseMoney(person.netPerPay, 0);
  }
  
  const targetAcc = (budget?.accounts || []).find(a => a.id === selectedAccountId);
  const targetAccName = (targetAcc?.name || '').toLowerCase();

  // 1. Explicit Funding Goals (New standard)
  const goals = (budget?.fundingGoals || []).filter(g => {
    if (g.contributorId !== person.id) return false;
    if (g.accountId === selectedAccountId) return true;
    if (targetAcc && g.accountId) {
      const goalAcc = (budget?.accounts || []).find(a => a.id === g.accountId);
      if (goalAcc && goalAcc.name && goalAcc.name.toLowerCase() === targetAccName) return true;
      if ((g.accountId === 'acc-mortgage-checking' || g.accountId.includes('mortgage')) && targetAccName.includes('mortgage')) return true;
      if ((g.accountId === 'acc-hoa-savings' || g.accountId.includes('hoa')) && targetAccName.includes('hoa')) return true;
      if ((g.accountId === 'acc-bills-checking' || g.accountId.includes('bills')) && targetAccName.includes('bills')) return true;
    }
    return false;
  });
  if (goals.length > 0) {
    return round2(goals.reduce((sum, g) => round2(sum + goalPerPay(g)), 0));
  }

  // 2. Legacy Account Allocations
  if (person.accountAllocations) {
    if (person.accountAllocations[selectedAccountId] !== undefined && person.accountAllocations[selectedAccountId] !== 'remaining') {
      return parseMoney(person.accountAllocations[selectedAccountId], 0);
    }
    for (const [accKey, val] of Object.entries(person.accountAllocations)) {
      if (val === 'remaining') continue;
      if ((accKey.includes('mortgage') || accKey === 'acc-mortgage-checking') && targetAccName.includes('mortgage')) return parseMoney(val, 0);
      if ((accKey.includes('hoa') || accKey === 'acc-hoa-savings') && targetAccName.includes('hoa')) return parseMoney(val, 0);
      if ((accKey.includes('bills') || accKey === 'acc-bills-checking') && targetAccName.includes('bills')) return parseMoney(val, 0);
    }
  }

  // 3. Fallback to Dynamic Bill Splitting
  return round2(getPersonBillPerPaycheckPortionForAccount(person, selectedAccountId, budget));
}

/**
 * Calculates the monthly bill obligation for a given person and account based on active bill splits.
 *
 * @param {Object} person
 * @param {string} accountId
 * @param {Object} budget
 * @returns {number}
 */
export function getPersonBillMonthlyPortionForAccount(person, accountId, budget) {
  if (!person || !accountId || !budget) return 0;
  const accountBills = (budget.bills || []).filter(b => !b.isArchived && b.accountId === accountId);
  const total = accountBills.reduce((sum, b) => {
    const amt = Math.abs(parseMoney(b.amount, 0));
    const period = b.period || 'Monthly';
    let monthlyCost = amt;
    if (period === 'Semi-Annual') monthlyCost = amt / 6;
    else if (period === 'Annual') monthlyCost = amt / 12;
    else if (period === 'Quarterly') monthlyCost = amt / 3;
    else if (period === 'Weekly') monthlyCost = (amt * 52) / 12;
    else if (period === 'Custom' || period === 'Specific Months') {
      const count = Array.isArray(b.dueMonths) && b.dueMonths.length > 0 ? b.dueMonths.length : 12;
      monthlyCost = (amt * count) / 12;
    }
    const pct = parseMoney(b.splits?.[person.id], 0);
    return sum + (monthlyCost * pct) / 100;
  }, 0);
  return round2(total);
}

/**
 * Calculates the per-paycheck bill obligation for a given person and account based on pay frequency.
 *
 * @param {Object} person
 * @param {string} accountId
 * @param {Object} budget
 * @returns {number}
 */
export function getPersonBillPerPaycheckPortionForAccount(person, accountId, budget) {
  if (!person || !accountId || !budget) return 0;
  const monthlyBills = getPersonBillMonthlyPortionForAccount(person, accountId, budget);
  if (monthlyBills <= 0) return 0;

  // Baseline budgeting convention (MONTHLY_DISPLAY_PERIODS): bi-weekly = /2, semi-monthly = /2, weekly = /4, monthly = /1
  return toPerPaycheckBudgetAmount(monthlyBills, person.payFrequency || 'bi-weekly');
}

/**
 * Calculates the monthly extra savings portion for a given person and account based on split percentages,
 * income ratio, or automatic buffer from goal allocations exceeding projected bills.
 *
 * @param {Object} account
 * @param {Object} person
 * @param {Object} budget
 * @returns {number}
 */
export function getAccountSaveExtraPersonPortion(account, person, budget) {
  if (!account || !person) return 0;
  const freq = String(person.payFrequency || 'semi-monthly').toLowerCase();
  const deposit = getPersonDepositAmountForAccount(person, account.id, budget);
  const monthlyDeposit = toMonthlyBudgetAmount(deposit, freq);
  const monthlyBills = getPersonBillMonthlyPortionForAccount(person, account.id, budget);
  return Math.max(0, round2(monthlyDeposit - monthlyBills));
}

/**
 * Calculates the per-paycheck extra savings deposit amount for a given person and account.
 * Savings overflow = deposit minus bills, strictly 2dp safe.
 * On a 3-paycheck bi-weekly month, the entire 3rd paycheck deposit routes to extra savings.
 *
 * @param {Object} person
 * @param {string} selectedAccountId - 'all' or specific account ID
 * @param {Object} budget
 * @returns {number}
 */
export function getPersonExtraSavingsDepositAmountForAccount(person, selectedAccountId = 'all', budget = null) {
  if (!person || !budget) return 0;

  if (!selectedAccountId || selectedAccountId === 'all') {
    const accounts = budget.accounts || [];
    const total = accounts.reduce((sum, acc) => {
      return sum + getPersonExtraSavingsDepositAmountForAccount(person, acc.id, budget);
    }, 0);
    return round2(total);
  }

  const targetAcc = (budget.accounts || []).find(a => a.id === selectedAccountId);
  if (!targetAcc) return 0;
  if (targetAcc.enableExtraSavings === false) return 0;

  const deposit = getPersonDepositAmountForAccount(person, selectedAccountId, budget);
  const bills   = getPersonBillPerPaycheckPortionForAccount(person, selectedAccountId, budget);
  return Math.max(0, round2(deposit - bills));
}

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

export const MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

/**
 * Returns an array of 1-based month indices (1..12) when a bill is due.
 * @param {Object} bill
 * @returns {number[]}
 */
export function getBillDueMonths(bill) {
  if (!bill) return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  
  const period = bill.period || 'Monthly';
  if (period === 'Monthly') return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

  let rawMonths = [];
  if (Array.isArray(bill.dueMonths) && bill.dueMonths.length > 0) {
    rawMonths = bill.dueMonths.map(Number).filter(m => m >= 1 && m <= 12).sort((a, b) => a - b);
  } else if (bill.dueMonth) {
    const m = parseInt(bill.dueMonth, 10);
    if (!isNaN(m) && m >= 1 && m <= 12) rawMonths = [m];
  }

  if (period === 'Annual') {
    return rawMonths.length > 0 ? [rawMonths[0]] : [1];
  }

  if (period === 'Semi-Annual') {
    if (rawMonths.length === 2) return rawMonths;
    if (rawMonths.length > 0 && rawMonths.length < 2) {
      const secondMonth = ((rawMonths[0] + 5) % 12) + 1;
      return [rawMonths[0], secondMonth].sort((a, b) => a - b);
    }
    return [1, 7];
  }

  if (period === 'Quarterly') {
    if (rawMonths.length === 4) return rawMonths;
    if (rawMonths.length > 0 && rawMonths.length < 4) {
      const m1 = rawMonths[0];
      return [m1, ((m1 + 2) % 12) + 1, ((m1 + 5) % 12) + 1, ((m1 + 8) % 12) + 1].sort((a, b) => a - b);
    }
    return [1, 4, 7, 10];
  }

  if (period === 'Custom' || period === 'Specific Months') {
    return rawMonths.length > 0 ? rawMonths : [1];
  }
  
  return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
}

/**
 * Checks if a bill is due in a given month (1-based 1..12 or 0-based 0..11 if isZeroBased=true).
 * @param {Object} bill
 * @param {number} monthNum - Month index
 * @param {boolean} [isZeroBased=false]
 * @returns {boolean}
 */
export function isBillDueInMonth(bill, monthNum, isZeroBased = false) {
  const m1Based = isZeroBased ? monthNum + 1 : monthNum;
  const period = bill?.period || 'Monthly';
  if (period === 'Monthly') return true;
  const dueMonths = getBillDueMonths(bill);
  return dueMonths.includes(m1Based);
}

/**
 * Computes the exact next upcoming due Date for a bill relative to refDate.
 * @param {Object} bill
 * @param {Date} [refDate=new Date()]
 * @returns {Date}
 */
export function getNextBillDueDate(bill, refDate = new Date()) {
  const dueDay = parseInt(bill?.dueDay, 10) || 1;
  const dueMonths = getBillDueMonths(bill); // 1..12
  
  const refYear = refDate.getFullYear();
  const refMonth = refDate.getMonth(); // 0..11

  // Search forward up to 2 years
  for (let y = refYear; y <= refYear + 2; y++) {
    for (let m = 1; m <= 12; m++) {
      if (y === refYear && (m - 1) < refMonth) continue;
      
      if (dueMonths.includes(m)) {
        const daysInCandidateMonth = new Date(y, m, 0).getDate();
        const actualDay = Math.min(dueDay, daysInCandidateMonth);
        const candidate = new Date(y, m - 1, actualDay);
        
        // Compare dates normalized to 00:00:00 vs 23:59:59
        const candCopy = new Date(candidate.getFullYear(), candidate.getMonth(), candidate.getDate(), 23, 59, 59);
        const refCopy = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0);
        
        if (candCopy >= refCopy) {
          return candidate;
        }
      }
    }
  }

  return new Date(refYear, refMonth, dueDay);
}

/**
 * Formats due month(s) description for display (e.g. "Nov", "Jan, Jul", "Jan, Apr, Jul, Oct").
 * @param {Object} bill
 * @returns {string}
 */
export function formatBillDueMonths(bill) {
  const period = bill?.period || 'Monthly';
  if (period === 'Monthly') return 'Every Month';
  const dueMonths = getBillDueMonths(bill);
  if (dueMonths.length === 12) return 'Every Month';
  if (dueMonths.length === 0) return 'None';
  return dueMonths.map(m => MONTH_SHORT_NAMES[m - 1]).join(', ');
}

