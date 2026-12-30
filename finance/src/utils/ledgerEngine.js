// @ts-nocheck
import {
  isPersonDepositDay,
  getPersonDepositAmountForAccount,
  getPersonExtraSavingsDepositAmountForAccount,
  getPersonDepositDatesForMonth,
  effectiveDueDay,
  isBillDueInMonth
} from './paydayUtils.js';
import { round2, parseMoney } from './formatters.js';
import {
  resolveAccountInterestConfig,
  getInterestCreditDateForMonth,
  resolveAccountInterestForDate
} from './interestEngine.js';
import { formatLocalIso } from './businessDays.js';

export const LEDGER_SOURCE = {
  PROJECTED: 'projected',
  ACTUAL_IMPORT: 'actual-import',
  MANUAL: 'manual',
  MOVED: 'moved'
};

/**
 * Excludes soft-voided transactions from balance math and lock-boundary detection.
 * Voided transactions remain readable (via GET) but never contribute to totals.
 * @param {any} tx
 * @returns {boolean}
 */
export function isActiveTransaction(tx) {
  return !tx || tx.status !== 'voided';
}

/**
 * Shared daily bucket routing and bidirectional deficit spillover (Decision 3 Option A).
 * - Interest routes strictly to Reg (signed).
 * - Other routes to Extra when showExtra is true (falls back to Reg when Extra is disabled).
 * - Bidirectional spillover:
 *   1. Extra -> Reg (`spilloverToReg`): Extra covers Reg bill deficit when regEnding < 0 && extraEnding > 0.
 *   2. Reg -> Extra (`spilloverToExtra`): Reg covers Extra/Other deficit when extraEnding < 0 && regEnding > 0.
 * Guarantee: regEnding + (showExtra ? extraEnding : 0) === totalEnd to the exact cent with zero -0.
 *
 * @param {Object} params
 * @param {number} params.runningReg
 * @param {number} params.runningExtra
 * @param {number} params.regCredits
 * @param {number} params.dayBills
 * @param {number} params.interestAmt
 * @param {number} params.extraAdd
 * @param {number} params.otherAmt
 * @param {boolean} params.showExtra
 * @returns {{ regEnding: number, extraEnding: number, totalEnd: number, spilloverToReg: number, spilloverToExtra: number }}
 */
export function applyBucketRoutingAndSpillover({
  runningReg = 0,
  runningExtra = 0,
  regCredits = 0,
  dayBills = 0,
  interestAmt = 0,
  extraAdd = 0,
  otherAmt = 0,
  showExtra = true
}) {
  let regEnding = round2(runningReg + regCredits - dayBills + interestAmt + (showExtra ? 0 : otherAmt));
  let extraEnding = showExtra ? round2(runningExtra + extraAdd + otherAmt) : 0;
  let spilloverToReg = 0;
  let spilloverToExtra = 0;

  if (showExtra) {
    if (extraEnding < 0 && regEnding > 0) {
      const transfer = round2(Math.min(regEnding, -extraEnding));
      extraEnding = round2(extraEnding + transfer);
      regEnding = round2(regEnding - transfer);
      spilloverToExtra = transfer;
    } else if (regEnding < 0 && extraEnding > 0) {
      const transfer = round2(Math.min(extraEnding, -regEnding));
      regEnding = round2(regEnding + transfer);
      extraEnding = round2(extraEnding - transfer);
      spilloverToReg = transfer;
    }
  }

  const totalEnd = round2(regEnding + (showExtra ? extraEnding : 0));
  return { regEnding, extraEnding, totalEnd, spilloverToReg, spilloverToExtra };
}

/**
 * Shared account starting balance and importedLedgerRows delta patch builder (P2-B).
 * Ensures AccountsPeoplePanel and LedgerView compute identical round2() balance updates.
 *
 * @param {Object} targetAcc
 * @param {{ startingBalance: number|string, extraStartingBalance?: number|string, startDate?: string }} nextVals
 * @returns {Object} Account update patch
 */
export function buildAccountStartingBalancePatch(targetAcc, { startingBalance, extraStartingBalance, startDate }) {
  const showExtra = targetAcc?.enableExtraSavings !== false;
  const currentReg = parseMoney(targetAcc?.startingBalance, 0);
  const currentExtra = parseMoney(targetAcc?.extraStartingBalance, 0);
  const nextReg = round2(parseMoney(startingBalance, currentReg));
  const nextExtra = extraStartingBalance !== undefined
    ? round2(parseMoney(extraStartingBalance, currentExtra))
    : currentExtra;

  const patches = {
    startingBalance: nextReg,
    extraStartingBalance: nextExtra
  };
  if (startDate) {
    patches.startDate = startDate;
    patches.balanceAsOfDate = startDate;
  }

  if (targetAcc?.importedLedgerRows && typeof targetAcc.importedLedgerRows === 'object') {
    const deltaReg = round2(nextReg - currentReg);
    const deltaExtra = round2(nextExtra - currentExtra);
    if (deltaReg !== 0 || deltaExtra !== 0) {
      const dates = Object.keys(targetAcc.importedLedgerRows).sort();
      const firstDate = dates[0];
      const updatedImportRows = {};
      for (const [dKey, rData] of Object.entries(targetAcc.importedLedgerRows)) {
        if (!rData || typeof rData !== 'object') {
          updatedImportRows[dKey] = rData;
          continue;
        }
        if (dKey === firstDate) {
          const nextRegEnd = round2(parseMoney(rData.regEnding ?? nextReg, nextReg) + deltaReg);
          const nextExtraEnd = round2(parseMoney(rData.extraEnding ?? nextExtra, nextExtra) + deltaExtra);
          updatedImportRows[dKey] = {
            ...rData,
            regBeg: nextReg,
            extraBeg: nextExtra,
            totalBeg: round2(nextReg + (showExtra ? nextExtra : 0)),
            regEnding: nextRegEnd,
            extraEnding: nextExtraEnd,
            totalEnding: round2(nextRegEnd + (showExtra ? nextExtraEnd : 0))
          };
        } else {
          const nextRegBeg = rData.regBeg !== undefined ? round2(parseMoney(rData.regBeg, 0) + deltaReg) : rData.regBeg;
          const nextExtraBeg = rData.extraBeg !== undefined ? round2(parseMoney(rData.extraBeg, 0) + deltaExtra) : rData.extraBeg;
          const nextRegEnd = rData.regEnding !== undefined ? round2(parseMoney(rData.regEnding, 0) + deltaReg) : rData.regEnding;
          const nextExtraEnd = rData.extraEnding !== undefined ? round2(parseMoney(rData.extraEnding, 0) + deltaExtra) : rData.extraEnding;
          updatedImportRows[dKey] = {
            ...rData,
            regBeg: nextRegBeg,
            extraBeg: nextExtraBeg,
            totalBeg: (nextRegBeg !== undefined && nextExtraBeg !== undefined)
              ? round2(nextRegBeg + (showExtra ? nextExtraBeg : 0))
              : rData.totalBeg,
            regEnding: nextRegEnd,
            extraEnding: nextExtraEnd,
            totalEnding: (nextRegEnd !== undefined && nextExtraEnd !== undefined)
              ? round2(nextRegEnd + (showExtra ? nextExtraEnd : 0))
              : rData.totalEnding
          };
        }
      }
      patches.importedLedgerRows = updatedImportRows;
    }
  }

  return patches;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatLocalTodayIso() {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
}

function formatPreviousDayIso(isoDateStr) {
  const [y, m, d] = isoDateStr.split('-').map(Number);
  const prev = new Date(y, m - 1, d - 1);
  return `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}-${String(prev.getDate()).padStart(2, '0')}`;
}

/**
 * Resolves the monthly status of a single bill for an account using dailyMatrix actuals,
 * lineItems overrides, and active transactions. Single source of truth across Ledger,
 * Dashboard, Bills, and MUSE API ledger builders.
 *
 * @param {Object} bill
 * @param {string} accountId
 * @param {string} monthKey - YYYY-MM
 * @param {Object} [options]
 * @param {Object} [options.dailyMatrix]
 * @param {Array} [options.lineItems]
 * @param {Array} [options.transactions]
 * @param {string} [options.todayStr]
 */
export function resolveBillMonthState(bill, accountId, monthKey, {
  dailyMatrix = {},
  lineItems = [],
  transactions = [],
  todayStr
} = {}) {
  const resolvedTodayStr = (typeof todayStr === 'string' && ISO_DATE_RE.test(todayStr))
    ? todayStr
    : formatLocalTodayIso();
  const todayMonthKey = resolvedTodayStr.slice(0, 7);

  if (!bill || !monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) {
    return {
      billId: bill?.id || null,
      accountId,
      monthKey,
      dueDay: 1,
      dueIsoDate: '',
      isDue: false,
      plannedAmount: 0,
      actualAmount: null,
      effectiveAmount: 0,
      hasActualInMonth: false,
      hasMatrixActualInMonth: false,
      hasZeroDueDayOverride: false,
      matrixActualDays: [],
      lineItemActual: null,
      paidDate: null,
      status: 'not_due'
    };
  }

  const [yStr, mStr] = monthKey.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10) - 1;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const dueDay = effectiveDueDay(bill, year, month);
  const isDue = !bill.isArchived && isBillDueInMonth(bill, month, true);
  const dueIsoDate = `${monthKey}-${String(dueDay).padStart(2, '0')}`;
  const plannedAmount = isDue ? round2(bill.amount, 0) : 0;

  const targetAccId = accountId || bill.accountId;
  const matrixActualDays = [];
  let matrixActualTotal = 0;

  for (let d = 1; d <= daysInMonth; d++) {
    const val = dailyMatrix[`${targetAccId}_${monthKey}_${d}_bill_${bill.id}`];
    if (val !== undefined && val !== null && val !== '') {
      const parsed = round2(parseMoney(val, 0));
      if (parsed !== 0) {
        matrixActualDays.push(d);
        matrixActualTotal = round2(matrixActualTotal + parsed);
      }
    }
  }

  const dueKey = `${targetAccId}_${monthKey}_${dueDay}_bill_${bill.id}`;
  const dueRawVal = dailyMatrix[dueKey];
  const hasZeroDueDayOverride =
    dueRawVal !== undefined &&
    dueRawVal !== null &&
    dueRawVal !== '' &&
    round2(parseMoney(dueRawVal, 0)) === 0;

  const matchedLineItem = (lineItems || []).find(
    li => li && li.billId === bill.id && li.monthKey === monthKey
  );
  const lineItemActual = (matchedLineItem && matchedLineItem.actualAmount !== undefined && matchedLineItem.actualAmount !== null && matchedLineItem.actualAmount !== '')
    ? round2(parseMoney(matchedLineItem.actualAmount, 0))
    : null;
  const lineItemPaidDate = matchedLineItem?.paidDate || null;

  const matchingTxns = (transactions || []).filter(
    t => isActiveTransaction(t) &&
      t.billId === bill.id &&
      t.accountId === targetAccId &&
      typeof t.date === 'string' &&
      t.date.startsWith(`${monthKey}-`)
  );
  let txnActualTotal = 0;
  let txnPaidDate = null;
  if (matchingTxns.length > 0) {
    matchingTxns.forEach(t => {
      txnActualTotal = round2(txnActualTotal + Math.abs(parseMoney(t.amount, 0)));
      if (!txnPaidDate || t.date < txnPaidDate) txnPaidDate = t.date;
    });
  }

  const hasMatrixActualInMonth = matrixActualDays.length > 0;
  const hasActualInMonth = hasMatrixActualInMonth || lineItemActual !== null || matchingTxns.length > 0;

  let actualAmount = null;
  if (hasMatrixActualInMonth) {
    actualAmount = matrixActualTotal;
  } else if (lineItemActual !== null) {
    actualAmount = lineItemActual;
  } else if (matchingTxns.length > 0) {
    actualAmount = txnActualTotal;
  }

  let paidDate;
  if (hasMatrixActualInMonth) {
    paidDate = `${monthKey}-${String(matrixActualDays[0]).padStart(2, '0')}`;
  } else {
    paidDate = lineItemPaidDate || txnPaidDate || null;
  }

  let status;
  if (hasActualInMonth) {
    status = 'paid';
  } else if (hasZeroDueDayOverride) {
    status = 'suppressed';
  } else if (!isDue) {
    status = 'not_due';
  } else if (monthKey === todayMonthKey && dueIsoDate <= resolvedTodayStr) {
    status = 'unpaid_planned';
  } else if (monthKey < todayMonthKey) {
    status = 'unpaid_past';
  } else {
    status = 'planned';
  }

  let effectiveAmount = 0;
  if (hasActualInMonth) {
    effectiveAmount = actualAmount;
  } else if (hasZeroDueDayOverride) {
    effectiveAmount = 0;
  } else if (isDue) {
    effectiveAmount = plannedAmount;
  }

  return {
    billId: bill.id,
    accountId: targetAccId,
    monthKey,
    dueDay,
    dueIsoDate,
    isDue,
    plannedAmount,
    actualAmount,
    effectiveAmount: round2(effectiveAmount),
    hasActualInMonth,
    hasMatrixActualInMonth,
    hasZeroDueDayOverride,
    matrixActualDays,
    lineItemActual,
    paidDate,
    status
  };
}

/**
 * Resolves a single bill's amount and status for a specific ledger day.
 * Preserves locked historical actuals and prevents double-counting when an actual
 * replaces a planned bill on another day of the same month.
 * On locked dates inside the CURRENT month (monthKey === todayMonthKey), unpaid
 * scheduled bills still project as `unpaid_planned` until an actual is entered.
 *
 * @param {Object} bill
 * @param {string} accountId
 * @param {number} year
 * @param {number} month - 0-indexed
 * @param {number} day - 1-indexed
 * @param {Object} [options]
 * @returns {{ amount: number, status: string }}
 */
export function resolveBillDayValue(bill, accountId, year, month, day, {
  dailyMatrix = {},
  monthState,
  isLockedDay = false,
  todayStr
} = {}) {
  const resolvedTodayStr = (typeof todayStr === 'string' && ISO_DATE_RE.test(todayStr))
    ? todayStr
    : formatLocalTodayIso();
  const todayMonthKey = resolvedTodayStr.slice(0, 7);
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const bVal = dailyMatrix[`${accountId}_${monthKey}_${day}_bill_${bill.id}`];

  // Tier 1: Explicit dailyMatrix cell on this day (protects historical actuals and explicit 0 suppressions)
  if (bVal !== undefined && bVal !== null && bVal !== '') {
    const amt = round2(parseMoney(bVal, 0));
    return { amount: amt, status: amt !== 0 ? 'actual' : 'suppressed' };
  }

  const isDueDay = effectiveDueDay(bill, year, month) === day && isBillDueInMonth(bill, month, true);
  if (!isDueDay) {
    return { amount: 0, status: 'none' };
  }

  // Tier 2: Unlocked day
  if (!isLockedDay) {
    if (monthState?.hasMatrixActualInMonth) {
      return { amount: 0, status: 'paid_other_day' };
    }
    if (monthState && monthState.lineItemActual !== null) {
      return { amount: round2(parseMoney(monthState.lineItemActual, 0)), status: 'actual' };
    }
    if (!bill.isArchived) {
      return { amount: round2(bill.amount, 0), status: 'planned' };
    }
    return { amount: 0, status: 'none' };
  }

  // Tier 3: Locked day
  if (bill.isArchived) {
    return { amount: 0, status: 'none' };
  }
  if (monthKey === todayMonthKey && !monthState?.hasActualInMonth) {
    return { amount: round2(bill.amount, 0), status: 'unpaid_planned' };
  }
  return { amount: 0, status: monthState?.hasActualInMonth ? 'paid_other_day' : 'locked_none' };
}

/**
 * Summarizes monthly planned, actual, paid, and unpaid bill states for an account (or 'all').
 */
export function summarizeAccountBillsForMonth({
  bills = [],
  accountId = 'all',
  monthKey,
  dailyMatrix = {},
  lineItems = [],
  transactions = [],
  todayStr
} = {}) {
  const activeBills = (bills || []).filter(b =>
    b && !b.isArchived && (accountId === 'all' || b.accountId === accountId)
  );
  const items = activeBills.map(bill =>
    resolveBillMonthState(bill, bill.accountId, monthKey, {
      dailyMatrix,
      lineItems,
      transactions,
      todayStr
    })
  );

  let plannedTotal = 0;
  let actualTotal = 0;
  let effectiveTotal = 0;
  let paidCount = 0;
  let unpaidCount = 0;
  let unpaidPlannedCount = 0;
  let upcomingPlannedCount = 0;

  items.forEach(item => {
    plannedTotal = round2(plannedTotal + item.plannedAmount);
    if (item.hasActualInMonth && item.actualAmount !== null) {
      actualTotal = round2(actualTotal + item.actualAmount);
      paidCount += 1;
    } else if (item.status === 'unpaid_planned') {
      unpaidCount += 1;
      unpaidPlannedCount += 1;
    } else if (item.status === 'planned') {
      unpaidCount += 1;
      upcomingPlannedCount += 1;
    } else if (item.status === 'unpaid_past') {
      unpaidCount += 1;
    }
    effectiveTotal = round2(effectiveTotal + item.effectiveAmount);
  });

  return {
    items,
    plannedTotal,
    actualTotal,
    effectiveTotal,
    paidCount,
    unpaidCount,
    unpaidPlannedCount,
    upcomingPlannedCount
  };
}

/**
 * Computes the effective historical lock boundary for an account across all ledger engines.
 * Keeps all past dates (< todayStr) locked on imported accounts so scheduled projections never
 * inject duplicates into history, while unlocking todayStr onward (unless a real bank transaction
 * already posted on todayStr) so bills and earner credits project cleanly going forward.
 */
export function computeEffectiveLockBoundary({
  account,
  transactions = [],
  todayStr
} = {}) {
  const resolvedTodayStr = (typeof todayStr === 'string' && ISO_DATE_RE.test(todayStr))
    ? todayStr
    : formatLocalTodayIso();
  const yesterdayStr = formatPreviousDayIso(resolvedTodayStr);

  if (!account || !account.id) {
    return {
      isImportMode: false,
      effectiveLockEnd: null,
      maxDataDate: null,
      maxHistoricalTxnDate: null,
      hasStaleRows: false,
      hasFutureImportRows: false,
      todayStr: resolvedTodayStr,
      yesterdayStr
    };
  }

  const accTxns = (transactions || []).filter(
    t => t && t.status !== 'voided' && t.accountId === account.id && typeof t.date === 'string' && ISO_DATE_RE.test(t.date) && t.date <= resolvedTodayStr
  );
  const maxHistoricalTxnDate = accTxns.length > 0
    ? accTxns.reduce((max, t) => (t.date > max ? t.date : max), accTxns[0].date)
    : null;

  const rawImportedRows = (account.importedLedgerRows && typeof account.importedLedgerRows === 'object')
    ? account.importedLedgerRows
    : {};
  const importedDates = Object.keys(rawImportedRows)
    .filter(d => ISO_DATE_RE.test(d))
    .sort();

  const isImportMode = account.ledgerMode === 'import' || importedDates.length > 0 || accTxns.length > 0;
  const hasFutureImportRows = importedDates.some(d => d > resolvedTodayStr);
  const hasTodayTxn = Boolean(maxHistoricalTxnDate && maxHistoricalTxnDate >= resolvedTodayStr);
  const hasStaleTodayImportRow = !hasTodayTxn && importedDates.includes(resolvedTodayStr) && hasFutureImportRows;
  const hasStaleRows = hasFutureImportRows || hasStaleTodayImportRow;

  let effectiveLockEnd = null;
  if (isImportMode) {
    // Lock strictly through yesterdayStr so past dates never receive duplicate projections,
    // while todayStr and future dates project forward cleanly (unless a real bank txn posted today).
    effectiveLockEnd = hasTodayTxn ? resolvedTodayStr : yesterdayStr;
  }

  return {
    isImportMode,
    effectiveLockEnd,
    maxDataDate: effectiveLockEnd,
    maxHistoricalTxnDate,
    hasStaleRows,
    hasFutureImportRows,
    todayStr: resolvedTodayStr,
    yesterdayStr
  };
}

export function allocateEarnerCredit(person, accountId, year, month, day, budget, dailyMatrix = {}, options = {}) {
  if (!person) return { earnerDeposit: 0, earnerExtra: 0, earnerReg: 0, source: LEDGER_SOURCE.PROJECTED };

  if (accountId === 'all' && budget?.accounts?.length) {
    let totalDeposit = 0;
    let totalExtra = 0;
    let totalReg = 0;
    let anyActual = false;
    let anyManual = false;

    const subOptions = { ...options };
    delete subOptions.planDeposit;
    delete subOptions.planExtra;

    budget.accounts.forEach(acc => {
      const isEnabled = !acc.enabledEarners || !Array.isArray(acc.enabledEarners) || acc.enabledEarners.length === 0 || acc.enabledEarners.includes(person.id);
      if (!isEnabled) return;
      const subAlloc = allocateEarnerCredit(person, acc.id, year, month, day, budget, dailyMatrix, subOptions);
      totalDeposit = round2(totalDeposit + subAlloc.earnerDeposit);
      totalExtra = round2(totalExtra + subAlloc.earnerExtra);
      totalReg = round2(totalReg + subAlloc.earnerReg);
      if (subAlloc.source === LEDGER_SOURCE.ACTUAL_IMPORT) anyActual = true;
      if (subAlloc.source === LEDGER_SOURCE.MANUAL) anyManual = true;
    });

    const source = anyManual ? LEDGER_SOURCE.MANUAL : (anyActual ? LEDGER_SOURCE.ACTUAL_IMPORT : LEDGER_SOURCE.PROJECTED);
    return {
      earnerDeposit: round2(totalDeposit),
      earnerExtra: round2(totalExtra),
      earnerReg: round2(totalReg),
      source
    };
  }

  const targetAcc = (budget?.accounts || []).find(a => a.id === accountId);
  const showExtra = targetAcc ? targetAcc.enableExtraSavings !== false : true;

  const mKey = year + '-' + String(month + 1).padStart(2, '0');
  const c = dailyMatrix[accountId + '_' + mKey + '_' + day + '_credit_' + person.id];
  const ec = dailyMatrix[accountId + '_' + mKey + '_' + day + '_extra_credit_' + person.id];
  let isDepDay;
  if (options.depositDaysCache instanceof Map) {
    const depCacheKey = `${person.id}_${year}_${month}`;
    let depDaySet = options.depositDaysCache.get(depCacheKey);
    if (!depDaySet) {
      depDaySet = new Set(getPersonDepositDatesForMonth(person, year, month).map(d => d.getDate()));
      options.depositDaysCache.set(depCacheKey, depDaySet);
    }
    isDepDay = depDaySet.has(day);
  } else {
    isDepDay = isPersonDepositDay(person, year, month, day);
  }
  const projectedPlanDeposit = options.planDeposit !== undefined ? options.planDeposit : round2(getPersonDepositAmountForAccount(person, accountId, budget));
  const projectedPlanExtra = (!showExtra) ? 0 : (options.planExtra !== undefined ? options.planExtra : (projectedPlanDeposit > 0 ? round2(getPersonExtraSavingsDepositAmountForAccount(person, accountId, budget)) : 0));
  const projectedDeposit = (!options.isLockedDay && isDepDay) ? projectedPlanDeposit : 0;
  const projectedExtra = projectedDeposit > 0 ? projectedPlanExtra : 0;
  let earnerDeposit, earnerExtra, source;
  if (c !== undefined && c !== null && c !== '') {
    earnerDeposit = parseMoney(c, 0);
    if (ec !== undefined && ec !== null && ec !== '') {
      earnerExtra = parseMoney(ec, 0);
      source = LEDGER_SOURCE.MANUAL;
    } else {
      const billPortion = Math.max(0, round2(projectedPlanDeposit - projectedPlanExtra));
      const availableForExtra = Math.max(0, round2(earnerDeposit - billPortion));
      earnerExtra = showExtra ? Math.min(projectedPlanExtra, availableForExtra) : 0;
      source = LEDGER_SOURCE.ACTUAL_IMPORT;
    }
  } else {
    let finalProjected = projectedDeposit;
    if (finalProjected > 0 && hasImportedCreditInPayPeriod(person, accountId, year, month, day, budget, dailyMatrix, options.depositDaysCache)) {
      finalProjected = 0;
    }
    earnerDeposit = finalProjected;
    earnerExtra = finalProjected > 0 ? projectedExtra : 0;
    source = LEDGER_SOURCE.PROJECTED;
  }
  
  // Fix offset regression: negative extra savings should not mathematically inflate regular deposits
  const effectiveExtraToSubtract = Math.max(0, earnerExtra);
  const clampedExtraToSubtract = showExtra ? Math.min(effectiveExtraToSubtract, Math.max(0, earnerDeposit)) : 0;
  
  // earnerExtra preserves its true negative value if it's a deduction,
  // but we only subtract positive extra savings from the regular deposit.
  const clampedExtra = showExtra ? (earnerExtra < 0 ? earnerExtra : clampedExtraToSubtract) : 0;
  const earnerReg = Math.max(0, round2(earnerDeposit - clampedExtraToSubtract));
  
  return {
    earnerDeposit: round2(earnerDeposit),
    earnerExtra: round2(clampedExtra),
    earnerReg: round2(earnerReg),
    source
  };
}

/**
 * Checks whether an imported/stored credit exists for a person in the given account
 * within the pay period corresponding to the specified day.
 */
export function hasImportedCreditInPayPeriod(person, accountId, year, month, day, budget, dailyMatrix = {}, depositDaysCache = null) {
  if (!person || !accountId || !dailyMatrix) return false;
  const mKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  let targetDays;
  if (depositDaysCache instanceof Map) {
    const depCacheKey = `${person.id}_${year}_${month}`;
    let depDaySet = depositDaysCache.get(depCacheKey);
    if (!depDaySet) {
      depDaySet = new Set(getPersonDepositDatesForMonth(person, year, month).map(d => d.getDate()));
      depositDaysCache.set(depCacheKey, depDaySet);
    }
    targetDays = Array.from(depDaySet).sort((a, b) => a - b);
  } else {
    const targetDates = getPersonDepositDatesForMonth(person, year, month);
    targetDays = targetDates.map(d => d.getDate()).sort((a, b) => a - b);
  }
  if (targetDays.length === 0) return false;

  let startDay = 1;
  let endDay = daysInMonth;

  if (targetDays.length > 1) {
    let idx = targetDays.indexOf(day);
    if (idx === -1) {
      idx = targetDays.reduce((best, cur, i) => Math.abs(cur - day) < Math.abs(targetDays[best] - day) ? i : best, 0);
    }
    startDay = idx === 0 ? 1 : Math.floor((targetDays[idx - 1] + targetDays[idx]) / 2) + 1;
    endDay = idx === targetDays.length - 1 ? daysInMonth : Math.floor((targetDays[idx] + targetDays[idx + 1]) / 2);
  }

  for (let d = startDay; d <= endDay; d++) {
    if (d === day) continue;
    const val = dailyMatrix[`${accountId}_${mKey}_${d}_credit_${person.id}`];
    if (val !== undefined && val !== null && val !== '') {
      const num = parseMoney(val, 0);
      if (num > 0) return true;
    }
  }

  // Cross-month boundary check ONLY when the earner actually has a non-zero offset
  // that can shift a nominal payday across a month boundary (e.g. Jan 1 - 2 days = Dec 30).
  const hasOffset = (parseInt(person.postingOffsetBusinessDays, 10) || 0) !== 0
    || (parseInt(person.payOffsetDays, 10) || 0) !== 0;
  if (hasOffset) {
    if (day <= 3) {
      const prevMonthDate = new Date(year, month, 0);
      const prevMKey = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;
      const prevDays = prevMonthDate.getDate();
      for (let d = prevDays - 2; d <= prevDays; d++) {
        const val = dailyMatrix[`${accountId}_${prevMKey}_${d}_credit_${person.id}`];
        if (val !== undefined && val !== null && val !== '') {
          const num = parseMoney(val, 0);
          if (num > 0) return true;
        }
      }
    } else if (day >= daysInMonth - 2) {
      const nextMonthDate = new Date(year, month + 1, 1);
      const nextMKey = `${nextMonthDate.getFullYear()}-${String(nextMonthDate.getMonth() + 1).padStart(2, '0')}`;
      for (let d = 1; d <= 3; d++) {
        const val = dailyMatrix[`${accountId}_${nextMKey}_${d}_credit_${person.id}`];
        if (val !== undefined && val !== null && val !== '') {
          const num = parseMoney(val, 0);
          if (num > 0) return true;
        }
      }
    }
  }

  return false;
}

/**
 * Read-only diagnostic: lists future-dated credit overrides that differ from plan.
 * @param {Object} budget budget context
 * @param {Object} [dailyMatrix]
 * @returns {Array<{accountId, monthKey, day, personId, override:number, projected:number, diff:number}>}
 */
export function listFutureCreditOverrideDiagnostics(budget, dailyMatrix = {}) {
  const accounts = budget?.accounts || [];
  const people = budget?.people || [];
  const today = new Date();
  const results = [];

  accounts.forEach(acc => {
    const accPeople = (acc.enabledEarners && Array.isArray(acc.enabledEarners) && acc.enabledEarners.length > 0)
      ? people.filter(p => acc.enabledEarners.includes(p.id))
      : people;

    accPeople.forEach(p => {
      for (let m = 0; m < 12; m++) {
        const date = new Date(today.getFullYear(), m, 1);
        const year = date.getFullYear();
        const month = date.getMonth();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const mKey = year + '-' + String(month + 1).padStart(2, '0');

        for (let day = 1; day <= daysInMonth; day++) {
          const c = dailyMatrix[acc.id + '_' + mKey + '_' + day + '_credit_' + p.id];
          if (c === undefined || c === null || c === '') continue;
          const override = parseMoney(c, 0);
          const projected = round2(getPersonDepositAmountForAccount(p, acc.id, budget));
          if (Math.abs(override - projected) > 0.005) {
            results.push({
              accountId: acc.id,
              accountName: acc.name,
              monthKey: mKey,
              day,
              personId: p.id,
              personName: p.name,
              override: round2(override),
              projected: round2(projected),
              diff: round2(override - projected)
            });
          }
        }
      }
    });
  });

  return results;
}

function parseIsoDate(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return new Date(val.getFullYear(), val.getMonth(), val.getDate());
  }
  if (typeof val === 'string') {
    const parts = val.split('-');
    if (parts.length === 3) {
      const y = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10) - 1;
      const d = parseInt(parts[2], 10);
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) return new Date(y, m, d);
    }
    const d = new Date(val);
    if (!isNaN(d.getTime())) return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  return null;
}

function isInterestTxForEngine(tx) {
  if (!tx || tx.status === 'voided') return false;
  const desc = String(tx.description || '').toLowerCase();
  const notes = String(tx.notes || '').toLowerCase();
  const cat = String(tx.category || '').toLowerCase();
  return desc.includes('interest') || notes.includes('interest') || cat.includes('interest');
}

/**
 * Single-pass O(D) daily balance & interest simulation for one account.
 * Replaces repeated calls to calculateRunningBalanceAsOf across accrual windows.
 *
 * @param {Object} options
 * @returns {{ reg: number, extra: number, total: number, regEnding: number, extraEnding: number, totalEnd: number, balanceHistory: Map<string, number>, samplesByIso: Map<string, Object>, iterations: number, lastDayInterest: Object }}
 */
export function simulateAccountDailySeries({
  targetAccountId,
  targetDate,
  metadataState = {},
  dailyMatrix = {},
  transactions = [],
  lineItems = null,
  todayStr: customTodayStr = null,
  maxDays = 1826,
  sampleDates = null
}) {
  const accounts = metadataState.accounts || [];
  const targetAcc = accounts.find(a => a.id === targetAccountId) || accounts[0];
  const samplesByIso = new Map();
  const balanceHistory = new Map();
  const emptyInterest = { amount: 0, status: 'none', isEstimated: false };

  if (!targetAcc) {
    return { reg: 0, extra: 0, total: 0, regEnding: 0, extraEnding: 0, totalEnd: 0, balanceHistory, samplesByIso, iterations: 0, lastDayInterest: emptyInterest };
  }

  const resolvedAccId = targetAcc.id || targetAccountId;
  const showExtra = targetAcc.enableExtraSavings !== false;
  const startReg = parseMoney(targetAcc.startingBalance, 0);
  const startExtra = showExtra ? parseMoney(targetAcc.extraStartingBalance, 0) : 0;
  const effectiveStartDateStr = targetAcc.balanceAsOfDate || targetAcc.startDate || '2024-01-01';

  if (!targetDate) {
    const total = round2(startReg + startExtra);
    return { reg: startReg, extra: startExtra, total, regEnding: startReg, extraEnding: startExtra, totalEnd: total, balanceHistory, samplesByIso, iterations: 0, lastDayInterest: emptyInterest };
  }

  const accActiveTransactions = (transactions || []).filter(t => isActiveTransaction(t) && (!t.accountId || t.accountId === targetAccountId || t.accountId === resolvedAccId));
  const startDateObj = parseIsoDate(effectiveStartDateStr) || new Date(2024, 0, 1);
  const targetDateObj = parseIsoDate(targetDate);

  if (!targetDateObj || targetDateObj < startDateObj) {
    const targetIsoStr = targetDateObj
      ? `${targetDateObj.getFullYear()}-${String(targetDateObj.getMonth() + 1).padStart(2, '0')}-${String(targetDateObj.getDate()).padStart(2, '0')}`
      : '';
    const sum = accActiveTransactions
      .filter(t => t.accountId === targetAccountId && t.date && t.date <= targetIsoStr)
      .reduce((s, t) => s + parseMoney(t.amount, 0), 0);
    const reg = round2(startReg + sum);
    const total = round2(reg + startExtra);
    if (sampleDates && targetIsoStr && sampleDates.has(targetIsoStr)) {
      samplesByIso.set(targetIsoStr, {
        reg, extra: startExtra, total, regEnding: reg, extraEnding: startExtra, totalEnd: total,
        interestAmount: 0, interestStatus: 'none', interestIsEstimated: false,
        spilloverToReg: 0, spilloverToExtra: 0
      });
    }
    return { reg, extra: startExtra, total, regEnding: reg, extraEnding: startExtra, totalEnd: total, balanceHistory, samplesByIso, iterations: 0, lastDayInterest: emptyInterest };
  }

  let earliestTxnDate = null;
  const accountInterestTxns = [];
  for (let i = 0; i < accActiveTransactions.length; i++) {
    const t = accActiveTransactions[i];
    if (t.accountId === targetAccountId && t.date) {
      const pd = parseIsoDate(t.date);
      if (pd && (!earliestTxnDate || pd < earliestTxnDate)) earliestTxnDate = pd;
    }
    if (isInterestTxForEngine(t)) {
      accountInterestTxns.push(t);
    }
  }

  let simulationStartDate = startDateObj;
  if (earliestTxnDate && earliestTxnDate < simulationStartDate) {
    simulationStartDate = earliestTxnDate;
  }

  const allPeople = metadataState.people || [];
  const people = (targetAcc.enabledEarners && Array.isArray(targetAcc.enabledEarners) && targetAcc.enabledEarners.length > 0)
    ? allPeople.filter(p => targetAcc.enabledEarners.includes(p.id))
    : allPeople;
  const bills = (metadataState.bills || []).filter(b => b.accountId === targetAccountId);

  const { isImportMode, effectiveLockEnd } = computeEffectiveLockBoundary({
    account: targetAcc,
    transactions: accActiveTransactions,
    dailyMatrix,
    todayStr: customTodayStr
  });

  const earnerPlanCache = new Map();
  people.forEach(p => {
    const planDep = round2(getPersonDepositAmountForAccount(p, targetAccountId, metadataState));
    const planExtra = planDep > 0 ? round2(getPersonExtraSavingsDepositAmountForAccount(p, targetAccountId, metadataState)) : 0;
    earnerPlanCache.set(p.id, { planDeposit: planDep, planExtra });
  });

  const depositDaysCache = new Map();
  const resolvedLineItems = lineItems || metadataState.lineItems || [];
  const billMonthStateCache = new Map();
  const getBillMonthState = (bill, mKey) => {
    const cacheKey = `${bill.id}_${mKey}`;
    if (!billMonthStateCache.has(cacheKey)) {
      billMonthStateCache.set(cacheKey, resolveBillMonthState(bill, targetAccountId, mKey, {
        dailyMatrix,
        lineItems: resolvedLineItems,
        transactions: accActiveTransactions,
        todayStr: customTodayStr
      }));
    }
    return billMonthStateCache.get(cacheKey);
  };

  const interestConfig = resolveAccountInterestConfig(targetAcc);
  const interestEnabled = Boolean(interestConfig.enabled && interestConfig.apyPercent > 0);
  const interestCreditIsoByMonth = new Map();
  const monthPrefix = `${targetAccountId}_`;

  let runningReg = startReg;
  let runningExtra = startExtra;
  const fallbackStartTotal = round2(startReg + (showExtra ? startExtra : 0));
  let lastDayInterest = emptyInterest;

  const cur = new Date(simulationStartDate);
  let iterations = 0;
  while (cur <= targetDateObj && iterations < maxDays) {
    iterations++;
    const y = cur.getFullYear();
    const m = cur.getMonth();
    const d = cur.getDate();
    const mKey = `${y}-${String(m + 1).padStart(2, '0')}`;
    const isoDate = `${mKey}-${String(d).padStart(2, '0')}`;
    const dayPrefix = `${monthPrefix}${mKey}_${d}_`;
    const isLockedDay = Boolean(isImportMode && effectiveLockEnd && isoDate <= effectiveLockEnd);

    let dayCredits = 0;
    let dayExtraCredits = 0;
    for (let pi = 0; pi < people.length; pi++) {
      const p = people[pi];
      const depCacheKey = `${p.id}_${y}_${m}`;
      let depDaySet = depositDaysCache.get(depCacheKey);
      if (!depDaySet) {
        depDaySet = new Set(getPersonDepositDatesForMonth(p, y, m).map(dt => dt.getDate()));
        depositDaysCache.set(depCacheKey, depDaySet);
      }
      const cRaw = dailyMatrix[`${dayPrefix}credit_${p.id}`];
      const hasExplicitCredit = cRaw !== undefined && cRaw !== null && cRaw !== '';
      if (!hasExplicitCredit && (isLockedDay || !depDaySet.has(d))) continue;
      const plan = earnerPlanCache.get(p.id);
      const alloc = allocateEarnerCredit(p, targetAccountId, y, m, d, metadataState, dailyMatrix, {
        isLockedDay,
        planDeposit: plan?.planDeposit,
        planExtra: plan?.planExtra,
        depositDaysCache
      });
      dayCredits = round2(dayCredits + alloc.earnerReg);
      dayExtraCredits = round2(dayExtraCredits + alloc.earnerExtra);
    }

    let dayBills = 0;
    for (let bi = 0; bi < bills.length; bi++) {
      const b = bills[bi];
      const bRaw = dailyMatrix[`${dayPrefix}bill_${b.id}`];
      const hasExplicitBill = bRaw !== undefined && bRaw !== null && bRaw !== '';
      const monthState = getBillMonthState(b, mKey);
      if (!hasExplicitBill && monthState.dueDay !== d) continue;
      const resolved = resolveBillDayValue(b, targetAccountId, y, m, d, {
        dailyMatrix,
        monthState,
        isLockedDay,
        todayStr: customTodayStr
      });
      dayBills = round2(dayBills + resolved.amount);
    }

    const oVal = dailyMatrix[`${dayPrefix}other_amount`];
    const dayOther = typeof oVal === 'number' ? oVal : ((oVal !== undefined && oVal !== null && oVal !== '') ? parseMoney(oVal, 0) : 0);

    const ocVal = dailyMatrix[`${dayPrefix}other_credit_amount`];
    const dayOtherCredit = typeof ocVal === 'number' ? ocVal : ((ocVal !== undefined && ocVal !== null && ocVal !== '') ? parseMoney(ocVal, 0) : 0);

    const netOther = round2(dayOther + dayOtherCredit);

    let resolvedInterest = emptyInterest;
    const rawIntCell = dailyMatrix[`${dayPrefix}interest_amount`];
    const hasExplicitInt = rawIntCell !== undefined && rawIntCell !== null && rawIntCell !== '';

    let creditIsoForMonth = null;
    if (interestEnabled) {
      creditIsoForMonth = interestCreditIsoByMonth.get(mKey);
      if (creditIsoForMonth === undefined) {
        creditIsoForMonth = formatLocalIso(getInterestCreditDateForMonth(interestConfig, y, m));
        interestCreditIsoByMonth.set(mKey, creditIsoForMonth);
      }
    }

    if (hasExplicitInt || (interestEnabled && isoDate === creditIsoForMonth)) {
      const preInterest = applyBucketRoutingAndSpillover({
        runningReg,
        runningExtra,
        regCredits: dayCredits,
        dayBills,
        interestAmt: 0,
        extraAdd: dayExtraCredits,
        otherAmt: netOther,
        showExtra
      });
      resolvedInterest = resolveAccountInterestForDate({
        account: targetAcc,
        year: y,
        month: m,
        day: d,
        dailyMatrix,
        transactions: accActiveTransactions,
        isLockedDay,
        todayStr: customTodayStr,
        balanceHistory,
        currentDayPreInterestBalance: preInterest.totalEnd,
        fallbackBalance: fallbackStartTotal,
        config: interestConfig,
        creditIsoForMonth,
        accountInterestTxns
      });
    }

    const dayInterest = resolvedInterest.amount;
    lastDayInterest = resolvedInterest;

    const { regEnding, extraEnding, totalEnd: dayTotalEnd, spilloverToReg, spilloverToExtra } = applyBucketRoutingAndSpillover({
      runningReg,
      runningExtra,
      regCredits: dayCredits,
      dayBills,
      interestAmt: dayInterest,
      extraAdd: dayExtraCredits,
      otherAmt: netOther,
      showExtra
    });

    runningReg = regEnding;
    runningExtra = extraEnding;
    balanceHistory.set(isoDate, dayTotalEnd);

    if (sampleDates && sampleDates.has(isoDate)) {
      samplesByIso.set(isoDate, {
        reg: runningReg,
        extra: runningExtra,
        total: dayTotalEnd,
        regEnding: runningReg,
        extraEnding: runningExtra,
        totalEnd: dayTotalEnd,
        interestAmount: dayInterest,
        interestStatus: resolvedInterest.status,
        interestIsEstimated: Boolean(resolvedInterest.isEstimated),
        spilloverToReg: spilloverToReg || 0,
        spilloverToExtra: spilloverToExtra || 0
      });
    }

    cur.setDate(cur.getDate() + 1);
  }

  const total = round2(runningReg + (showExtra ? runningExtra : 0));
  return {
    reg: runningReg,
    extra: runningExtra,
    total,
    regEnding: runningReg,
    extraEnding: runningExtra,
    totalEnd: total,
    balanceHistory,
    samplesByIso,
    iterations,
    lastDayInterest
  };
}

/**
 * Canonical single-pass O(D) estimator for an account's interest credit on a given ISO date.
 * Shared by Settings preview modal, Interest header tooltip, Ledger, and MUSE API so every
 * surface produces the exact same cent value from the same accrual-period average daily balance.
 */
export function estimateAccountInterestForCreditDate({
  accountId,
  creditIso,
  todayStr,
  budget = {},
  dailyMatrix = {},
  interestConfigOverride = null
} = {}) {
  if (!accountId || !ISO_DATE_RE.test(creditIso || '')) {
    return { amount: 0, amountCents: 0, status: 'none', isEstimated: false };
  }
  const effectiveBudget = interestConfigOverride
    ? {
        ...budget,
        accounts: (budget.accounts || []).map(a =>
          a.id === accountId ? { ...a, interestSettings: interestConfigOverride } : a
        )
      }
    : budget;

  const sim = simulateAccountDailySeries({
    targetAccountId: accountId,
    targetDate: creditIso,
    metadataState: effectiveBudget,
    dailyMatrix: dailyMatrix || effectiveBudget.dailyMatrix || {},
    transactions: effectiveBudget.transactions || [],
    lineItems: effectiveBudget.lineItems || [],
    todayStr,
    sampleDates: new Set([creditIso])
  });
  const sample = sim.samplesByIso.get(creditIso);
  if (!sample) {
    return { amount: 0, amountCents: 0, status: 'none', isEstimated: false };
  }
  const amt = round2(sample.interestAmount || 0);
  const cents = Math.round(amt * 100);
  return {
    amount: amt,
    amountCents: cents,
    status: sample.interestStatus || 'none',
    isEstimated: Boolean(sample.interestIsEstimated)
  };
}

/**
 * Canonical running balance calculator for Finance OS.
 * Unifies balance simulation across LedgerDataContext and spreadsheet export.
 *
 * @param {Object} options
 * @param {string} options.targetAccountId
 * @param {string|Date} options.targetDate
 * @param {Object} options.metadataState - { accounts, people, bills, lineItems }
 * @param {Object} [options.dailyMatrix]
 * @param {Array} [options.transactions]
 * @param {Array} [options.lineItems]
 * @param {boolean} [options.detailed] - If true, returns balance breakdown object
 * @param {boolean} [options.includeBalanceHistory] - If true with detailed, includes balanceHistory Map
 * @param {string} [options.todayStr] - Custom ISO date string for today lock clamp
 * @param {number} [options.maxDays] - Safety cap for simulation loop iterations (default 1826: 5 years)
 * @returns {number|{reg: number, extra: number, total: number, regEnding: number, extraEnding: number, totalEnd: number, balanceHistory?: Map<string, number>}}
 */
export function calculateRunningBalanceAsOf({
  targetAccountId,
  targetDate,
  metadataState = {},
  dailyMatrix = {},
  transactions = [],
  lineItems = null,
  detailed = false,
  includeBalanceHistory = false,
  todayStr: customTodayStr = null,
  maxDays = 1826
}) {
  const sim = simulateAccountDailySeries({
    targetAccountId,
    targetDate,
    metadataState,
    dailyMatrix,
    transactions,
    lineItems,
    todayStr: customTodayStr,
    maxDays
  });
  const res = {
    reg: sim.reg,
    extra: sim.extra,
    total: sim.total,
    regEnding: sim.regEnding,
    extraEnding: sim.extraEnding,
    totalEnd: sim.totalEnd
  };
  if (includeBalanceHistory) {
    res.balanceHistory = sim.balanceHistory;
  }
  return detailed ? res : sim.total;
}
