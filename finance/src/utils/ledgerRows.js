// @ts-nocheck
/**
 * Pure ledger row builder for the Finance OS MUSE API.
 * Reuses the canonical `calculateRunningBalanceAsOf` engine (ledgerEngine.js) so the API
 * beginning/ending balances are 100% cent-exact with the UI (Dashboard + Ledger + spreadsheet).
 *
 * This is dependency-free of xlsx/DOM: imports only ledgerEngine.js + formatters.js + interestClassifier.js.
 */
import {
  calculateRunningBalanceAsOf,
  computeEffectiveLockBoundary,
  allocateEarnerCredit,
  applyBucketRoutingAndSpillover,
  resolveBillMonthState,
  resolveBillDayValue,
  isActiveTransaction
} from './ledgerEngine.js';
import {
  getPersonDepositAmountForAccount,
  getPersonExtraSavingsDepositAmountForAccount,
  effectiveDueDay,
  isBillDueInMonth
} from './paydayUtils.js';
import { round2, parseMoney } from './formatters.js';
import { dollarsToCents } from './interestClassifier.js';
import { resolveAccountInterestForDate } from './interestEngine.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseIso(iso) {
  if (!iso || !ISO_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function localTodayIso() {
  const t = new Date();
  return fmtIso(t);
}

function prevDayIso(iso) {
  const d = parseIso(iso);
  d.setDate(d.getDate() - 1);
  return fmtIso(d);
}

/** Deterministic entry id for a dailyMatrix cell: `${accountId}_${monthKey}_${day}_${field}`. */
export function buildEntryId(accountId, monthKey, day, field) {
  return `${accountId}_${monthKey}_${day}_${field}`;
}

/**
 * Parses a deterministic entry id back into its composite parts.
 * Matches a known field suffix first so underscore-containing fields
 * (`interest_amount`, `other_amount`, `other_credit_amount`) parse unambiguously.
 * accountId may contain underscores (joined back); monthKey is `yyyy-mm`.
 * @returns {{ accountId: string, monthKey: string, day: number, field: string }|null}
 */
export function parseEntryId(entryId) {
  if (typeof entryId !== 'string') return null;
  for (const field of EDITABLE_FIELDS) {
    const suffix = `_${field}`;
    if (!entryId.endsWith(suffix)) continue;
    const prefix = entryId.slice(0, -suffix.length); // `${accountId}_${monthKey}_${day}`
    const parts = prefix.split('_');
    if (parts.length < 3) return null;
    const day = parts.pop();
    const monthKey = parts.pop();
    const accountId = parts.join('_');
    if (!accountId || !MONTH_KEY_RE.test(monthKey)) return null;
    const dayNum = Number(day);
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
    return { accountId, monthKey, day: dayNum, field };
  }
  return null;
}

/** Editable dailyMatrix cell fields for a day, in display order. */
const EDITABLE_FIELDS = ['interest_amount', 'other_amount', 'other_credit_amount'];

/**
 * Builds detailed daily ledger rows for one account over an inclusive date range.
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {string} opts.fromIso - inclusive `yyyy-mm-dd`
 * @param {string} opts.toIso - inclusive `yyyy-mm-dd`
 * @param {string} [opts.todayStr]
 * @param {object} [opts.budget] - { accounts, people, bills, transactions, lineItems }
 * @param {object} [opts.dailyMatrix]
 * @returns {Array<object>}
 */
export function buildAccountLedgerRows({ accountId, fromIso, toIso, todayStr, budget = {}, dailyMatrix = {} } = {}) {
  const accounts = budget.accounts || [];
  const targetAcc = accounts.find(a => a.id === accountId);
  if (!targetAcc) return [];

  const from = parseIso(fromIso);
  const to = parseIso(toIso);
  if (!from || !to) return [];

  const today = (typeof todayStr === 'string' && ISO_RE.test(todayStr)) ? todayStr : localTodayIso();
  const showExtra = targetAcc.enableExtraSavings !== false;
  const transactions = (budget.transactions || []).filter(isActiveTransaction);
  const lineItems = budget.lineItems || [];

  const lockBoundary = computeEffectiveLockBoundary({
    account: targetAcc,
    transactions,
    dailyMatrix,
    todayStr: today
  });

  const effectiveStartDateStr = targetAcc.balanceAsOfDate || targetAcc.startDate || '2024-01-01';
  const startDateObj = parseIso(effectiveStartDateStr) || new Date(2024, 0, 1);
  const allAccTxnDates = transactions
    .filter(t => t.accountId === accountId && t.date)
    .map(t => t.date)
    .sort();
  const earliestTxnDate = allAccTxnDates.length > 0 ? parseIso(allAccTxnDates[0]) : null;
  let simulationStartDate = startDateObj;
  if (earliestTxnDate && earliestTxnDate < simulationStartDate) {
    simulationStartDate = earliestTxnDate;
  }

  const allPeople = budget.people || [];
  const people = (targetAcc.enabledEarners && Array.isArray(targetAcc.enabledEarners) && targetAcc.enabledEarners.length > 0)
    ? allPeople.filter(p => targetAcc.enabledEarners.includes(p.id))
    : allPeople;
  const bills = (budget.bills || []).filter(b => b.accountId === accountId);

  const earnerPlanCache = new Map();
  people.forEach(p => {
    const planDep = round2(getPersonDepositAmountForAccount(p, accountId, budget));
    const planExtra = planDep > 0 ? round2(getPersonExtraSavingsDepositAmountForAccount(p, accountId, budget)) : 0;
    earnerPlanCache.set(p.id, { planDeposit: planDep, planExtra });
  });

  const billMonthStateCache = new Map();
  const getBillMonthState = (bill, mKey) => {
    const cacheKey = `${bill.id}_${mKey}`;
    if (!billMonthStateCache.has(cacheKey)) {
      billMonthStateCache.set(cacheKey, resolveBillMonthState(bill, accountId, mKey, {
        dailyMatrix,
        lineItems,
        transactions,
        todayStr: today
      }));
    }
    return billMonthStateCache.get(cacheKey);
  };

  const initial = calculateRunningBalanceAsOf({
    targetAccountId: accountId,
    targetDate: prevDayIso(fmtIso(from)),
    metadataState: budget,
    dailyMatrix,
    transactions,
    lineItems,
    detailed: true,
    todayStr: today
  });

  let prevReg = initial.reg || 0;
  let prevExtra = showExtra ? (initial.extra || 0) : 0;
  let prevTotal = initial.total || 0;
  const fallbackStartTotal = round2(
    parseMoney(targetAcc.startingBalance, 0) + (showExtra ? parseMoney(targetAcc.extraStartingBalance, 0) : 0)
  );
  const balanceHistory = new Map();

  // Seed up to 65 prior days into balanceHistory so the first month's accrual period has exact balances
  const seedStart = new Date(from.getFullYear(), from.getMonth(), from.getDate() - 65);
  const seedCursor = new Date(seedStart < simulationStartDate ? simulationStartDate : seedStart);
  while (seedCursor < from) {
    const sIso = fmtIso(seedCursor);
    const sBal = calculateRunningBalanceAsOf({
      targetAccountId: accountId,
      targetDate: sIso,
      metadataState: budget,
      dailyMatrix,
      transactions,
      lineItems,
      detailed: true,
      todayStr: today
    });
    balanceHistory.set(sIso, round2(sBal.total || 0));
    seedCursor.setDate(seedCursor.getDate() + 1);
  }

  const rows = [];
  const maxDays = 3700;
  let iterations = 0;
  const cur = new Date(from);

  while (cur <= to && iterations < maxDays) {
    iterations++;
    const y = cur.getFullYear();
    const m = cur.getMonth();
    const d = cur.getDate();
    const iso = fmtIso(cur);
    const mKey = `${y}-${pad(m + 1)}`;

    const isLocked = Boolean(lockBoundary.isImportMode && lockBoundary.effectiveLockEnd && iso <= lockBoundary.effectiveLockEnd);

    const interestVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'interest_amount')];
    const otherVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_amount')];
    const otherCreditVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_credit_amount')];
    const otherDesc = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_desc')] || '';
    const otherCreditDesc = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_credit_desc')] || '';

    const dayOther = (otherVal !== undefined && otherVal !== null && otherVal !== '') ? parseMoney(otherVal, 0) : 0;
    const dayOtherCredit = (otherCreditVal !== undefined && otherCreditVal !== null && otherCreditVal !== '') ? parseMoney(otherCreditVal, 0) : 0;
    const netOther = round2(dayOther + dayOtherCredit);

    let dayInterest = (interestVal !== undefined && interestVal !== null && interestVal !== '') ? parseMoney(interestVal, 0) : 0;
    let interestStatus = (interestVal !== undefined && interestVal !== null && interestVal !== '')
      ? (dayInterest !== 0 ? 'actual' : 'suppressed')
      : 'none';
    let interestIsEstimated = false;

    let regEnd;
    let extraEnd;
    let totalEnd;
    let spilloverToReg = 0;
    let spilloverToExtra = 0;

    if (cur < simulationStartDate) {
      const preBal = calculateRunningBalanceAsOf({
        targetAccountId: accountId,
        targetDate: iso,
        metadataState: budget,
        dailyMatrix,
        transactions,
        lineItems,
        detailed: true,
        todayStr: today
      });
      regEnd = round2(preBal.reg || 0);
      extraEnd = showExtra ? round2(preBal.extra || 0) : 0;
      totalEnd = round2(preBal.total || 0);
    } else {
      if (cur.getTime() === simulationStartDate.getTime()) {
        prevReg = parseMoney(targetAcc.startingBalance, 0);
        prevExtra = showExtra ? parseMoney(targetAcc.extraStartingBalance, 0) : 0;
        prevTotal = round2(prevReg + (showExtra ? prevExtra : 0));
      }

      let dayCredits = 0;
      let dayExtraCredits = 0;
      people.forEach(p => {
        const plan = earnerPlanCache.get(p.id);
        const alloc = allocateEarnerCredit(p, accountId, y, m, d, budget, dailyMatrix, {
          isLockedDay: isLocked,
          planDeposit: plan?.planDeposit,
          planExtra: plan?.planExtra
        });
        dayCredits = round2(dayCredits + alloc.earnerReg);
        dayExtraCredits = round2(dayExtraCredits + alloc.earnerExtra);
      });

      let dayBills = 0;
      bills.forEach(b => {
        const monthState = getBillMonthState(b, mKey);
        const resolved = resolveBillDayValue(b, accountId, y, m, d, {
          dailyMatrix,
          monthState,
          isLockedDay: isLocked,
          todayStr: today
        });
        dayBills = round2(dayBills + resolved.amount);
      });

      const preInterest = applyBucketRoutingAndSpillover({
        runningReg: prevReg,
        runningExtra: prevExtra,
        regCredits: dayCredits,
        dayBills,
        interestAmt: 0,
        extraAdd: dayExtraCredits,
        otherAmt: netOther,
        showExtra
      });
      const resolvedInterest = resolveAccountInterestForDate({
        account: targetAcc,
        year: y,
        month: m,
        day: d,
        dailyMatrix,
        transactions,
        isLockedDay: isLocked,
        todayStr: today,
        balanceHistory,
        currentDayPreInterestBalance: preInterest.totalEnd,
        fallbackBalance: fallbackStartTotal
      });
      dayInterest = resolvedInterest.amount;
      interestStatus = resolvedInterest.status;
      interestIsEstimated = resolvedInterest.isEstimated;

      const routed = applyBucketRoutingAndSpillover({
        runningReg: prevReg,
        runningExtra: prevExtra,
        regCredits: dayCredits,
        dayBills,
        interestAmt: dayInterest,
        extraAdd: dayExtraCredits,
        otherAmt: netOther,
        showExtra
      });
      regEnd = round2(routed.regEnding || 0);
      extraEnd = showExtra ? round2(routed.extraEnding || 0) : 0;
      totalEnd = round2(routed.totalEnd || 0);
      spilloverToReg = routed.spilloverToReg || 0;
      spilloverToExtra = routed.spilloverToExtra || 0;
    }

    balanceHistory.set(iso, totalEnd);

    const interestCents = dollarsToCents(dayInterest);
    const otherCents = dollarsToCents(netOther);
    const sumEnd = round2(regEnd + extraEnd);
    const centDiff = Math.round((totalEnd - sumEnd) * 100);

    const entries = [];
    for (const field of EDITABLE_FIELDS) {
      const raw = dailyMatrix[buildEntryId(accountId, mKey, d, field)];
      if (raw === undefined || raw === null || raw === '') continue;
      const desc = field === 'other_amount' ? (otherDesc || null)
        : (field === 'other_credit_amount' ? (otherCreditDesc || null) : null);
      entries.push({
        entry_id: buildEntryId(accountId, mKey, d, field),
        account_id: accountId,
        date: iso,
        field,
        amount_cents: dollarsToCents(raw),
        description: desc
      });
    }

    const row = {
      date: iso,
      day: d,
      total_beg_cents: dollarsToCents(prevTotal),
      reg_beg_cents: dollarsToCents(prevReg),
      extra_beg_cents: showExtra ? dollarsToCents(prevExtra) : 0,
      interest_cents: interestCents,
      interest_status: interestStatus,
      interest_is_estimated: interestIsEstimated,
      other_cents: otherCents,
      spillover_to_reg_cents: dollarsToCents(spilloverToReg),
      spillover_to_extra_cents: dollarsToCents(spilloverToExtra),
      total_end_cents: dollarsToCents(totalEnd),
      reg_end_cents: dollarsToCents(regEnd),
      extra_end_cents: showExtra ? dollarsToCents(extraEnd) : 0,
      is_locked_historical: isLocked,
      notes: otherDesc || otherCreditDesc ? (otherDesc && otherCreditDesc ? `${otherDesc} | ${otherCreditDesc}` : (otherDesc || otherCreditDesc)) : null,
      reg_plus_extra_equals_total_end: centDiff === 0,
      cent_diff: centDiff
    };
    if (entries.length > 0) row.entries = entries;

    rows.push(row);

    prevReg = regEnd;
    prevExtra = extraEnd;
    prevTotal = totalEnd;

    cur.setDate(cur.getDate() + 1);
  }

  return rows;
}

/**
 * Canonical single-path estimator for an account's interest credit on a given ISO date.
 * Shared by Settings preview modal, Interest header tooltip, Ledger, and MUSE API so every
 * surface produces the exact same cent value from the same accrual-period average daily balance.
 *
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {string} opts.creditIso - YYYY-MM-DD
 * @param {string} [opts.todayStr]
 * @param {object} [opts.budget]
 * @param {object} [opts.dailyMatrix]
 * @param {object} [opts.interestConfigOverride] - Optional draft interestSettings for Settings preview
 * @returns {{ amount: number, amountCents: number, status: string, isEstimated: boolean }}
 */
export function estimateAccountInterestForCreditDate({
  accountId,
  creditIso,
  todayStr,
  budget = {},
  dailyMatrix = {},
  interestConfigOverride = null
} = {}) {
  if (!accountId || !ISO_RE.test(creditIso || '')) {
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

  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: creditIso,
    toIso: creditIso,
    todayStr,
    budget: effectiveBudget,
    dailyMatrix: dailyMatrix || effectiveBudget.dailyMatrix || {}
  });
  const row = rows[0];
  if (!row) {
    return { amount: 0, amountCents: 0, status: 'none', isEstimated: false };
  }
  const cents = Number(row.interest_cents) || 0;
  return {
    amount: round2(cents / 100),
    amountCents: cents,
    status: row.interest_status || 'none',
    isEstimated: Boolean(row.interest_is_estimated)
  };
}

/**
 * Computes column sums across the rows of a single month for `monthly_totals`.
 * @param {Array<object>} rows
 * @returns {object} integer-cent totals keyed by column.
 */
export function sumMonthlyTotals(rows) {
  const totals = {
    total_beg_cents: 0,
    reg_beg_cents: 0,
    extra_beg_cents: 0,
    interest_cents: 0,
    other_cents: 0,
    spillover_to_reg_cents: 0,
    spillover_to_extra_cents: 0,
    total_end_cents: 0,
    reg_end_cents: 0,
    extra_end_cents: 0
  };
  for (const r of rows) {
    for (const k of Object.keys(totals)) {
      totals[k] += Number(r[k]) || 0;
    }
  }
  return totals;
}

