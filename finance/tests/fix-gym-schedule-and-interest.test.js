import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getUsBankHolidaysForYear,
  isUsBankHoliday,
  isBusinessDay,
  adjustToBusinessDay,
  addBusinessDays,
  formatLocalIso
} from '../src/utils/businessDays.js';
import {
  getPersonTargetPayDaysForMonth,
  getPersonDepositDatesForMonth,
  getPersonNextOccurrences,
  describeEarnerSchedule
} from '../src/utils/paydayUtils.js';
import {
  resolveAccountInterestConfig,
  getDefaultInterestSettingsForAccount,
  getInterestCreditDateForMonth,
  getInterestAccrualPeriodForMonth,
  computeEstimatedInterest,
  findActualInterestInWindow,
  getAccountInterestYtd,
  describeInterestSchedule,
  roundHalfUp2,
  resolveAccountInterestForDate
} from '../src/utils/interestEngine.js';
import {
  runBudgetMigrations,
  migrateGymCreditAndInterestDefaults,
  CURRENT_BUDGET_SCHEMA_VERSION
} from '../src/migrations/budgetMigrations.js';
import { getInterestRecentTransactions } from '../src/utils/columnTooltipUtils.js';
import { calculateRunningBalanceAsOf } from '../src/utils/ledgerEngine.js';
import { buildAccountLedgerRows } from '../src/utils/ledgerRows.js';
import { processSpreadsheetImport } from '../src/utils/spreadsheet.js';
import { handleAccounts, handleDashboard } from '../functions/api/muse/handlers.js';
import { validateBudgetPayloadDetailed } from '../src/worker.js';
import { round2 } from '../src/utils/formatters.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GYM_EARNER = {
  id: 'person-gym-credit',
  name: 'Gym Credit',
  payFrequency: 'semi-monthly',
  payDay1: 15,
  payDay2: 'last',
  businessDayAdjustment: 'prior',
  postingOffsetBusinessDays: -1,
  payOffsetDays: 0,
  netPerPay: 11.25,
  isActive: true
};

function fmtMonthDays(person, year, month) {
  return getPersonDepositDatesForMonth(person, year, month).map(d => formatLocalIso(d));
}

describe('1. Generic earner schedule model & US Federal bank holiday calendar', () => {
  it('identifies Presidents Day 2027-02-15 as a US bank holiday', () => {
    const h2027 = getUsBankHolidaysForYear(2027);
    assert.equal(h2027.has('2027-02-15'), true);
    assert.equal(isUsBankHoliday('2027-02-15'), true);
    assert.equal(isBusinessDay('2027-02-15'), false);
    assert.equal(formatLocalIso(adjustToBusinessDay('2027-02-15', 'prior')), '2027-02-12');
    assert.equal(formatLocalIso(addBusinessDays('2027-02-12', -1)), '2027-02-11');
  });

  it('reproduces EVERY verified 2026 actual Gym Credit date', () => {
    const expected2026 = {
      0: ['2026-01-14', '2026-01-29'],
      1: ['2026-02-12', '2026-02-26'],
      2: ['2026-03-12', '2026-03-30'],
      3: ['2026-04-14', '2026-04-29'],
      4: ['2026-05-14', '2026-05-28'],
      5: ['2026-06-12', '2026-06-29'],
      6: ['2026-07-14', '2026-07-30'],
      7: ['2026-08-13', '2026-08-28'],
      8: ['2026-09-14', '2026-09-29'],
      9: ['2026-10-14', '2026-10-29'],
      10: ['2026-11-12', '2026-11-27'],
      11: ['2026-12-14', '2026-12-30']
    };
    for (const [mStr, expectedDates] of Object.entries(expected2026)) {
      const m = Number(mStr);
      assert.deepEqual(fmtMonthDays(GYM_EARNER, 2026, m), expectedDates, `2026 month ${m + 1}`);
    }
  });

  it('projects expected Gym Credit dates for Jan, Feb, Mar 2027 including Presidents Day', () => {
    assert.deepEqual(fmtMonthDays(GYM_EARNER, 2027, 0), ['2027-01-14', '2027-01-28']);
    assert.deepEqual(fmtMonthDays(GYM_EARNER, 2027, 1), ['2027-02-11', '2027-02-25']);
    assert.deepEqual(fmtMonthDays(GYM_EARNER, 2027, 2), ['2027-03-12', '2027-03-30']);
  });

  it('returns next 6 occurrences cleanly from Dec 15 2026', () => {
    const next6 = getPersonNextOccurrences(GYM_EARNER, '2026-12-15', 6);
    assert.deepEqual(next6, [
      '2026-12-30',
      '2027-01-14',
      '2027-01-28',
      '2027-02-11',
      '2027-02-25',
      '2027-03-12'
    ]);
    assert.ok(describeEarnerSchedule(GYM_EARNER).includes('Semi-Monthly'));
    assert.ok(describeEarnerSchedule(GYM_EARNER).includes('-1 biz day'));
  });

  it('preserves bi-weekly anchor date regression (including 3-paycheck months)', () => {
    const biWeeklyEarner = {
      id: 'p-biweekly',
      name: 'Anchor Earner',
      payFrequency: 'bi-weekly',
      anchorDate: '2026-01-02'
    };
    const jan2026 = getPersonTargetPayDaysForMonth(biWeeklyEarner, 2026, 0).map(d => formatLocalIso(d));
    assert.deepEqual(jan2026, ['2026-01-02', '2026-01-16', '2026-01-30']);
  });

  it('clamps semi-monthly month-end properly for February leap (2028) and non-leap (2027)', () => {
    const simpleSemi = {
      id: 'p-semi',
      payFrequency: 'semi-monthly',
      payDay1: 15,
      payDay2: 'last'
    };
    assert.deepEqual(fmtMonthDays(simpleSemi, 2027, 1), ['2027-02-15', '2027-02-28']);
    assert.deepEqual(fmtMonthDays(simpleSemi, 2028, 1), ['2028-02-15', '2028-02-29']);
  });
});

describe('2. Gym Credit V12 migration, projection repair & monthly totals', () => {
  const buildGymFixture = () => ({
    schemaVersion: 11,
    accounts: [
      {
        id: 'acc-bills-test',
        name: 'USAA Bills Checking',
        type: 'checking',
        startingBalance: 500,
        extraStartingBalance: 0,
        enableExtraSavings: false,
        startDate: '2026-12-01',
        ledgerMode: 'import',
        enabledEarners: ['person-gym-credit']
      }
    ],
    people: [
      {
        id: 'person-gym-credit',
        name: 'Gym Credit',
        payFrequency: 'bi-weekly',
        payDay1: 2,
        payDay2: 16,
        payOffsetDays: 0,
        netPerPay: 11.25
      }
    ],
    bills: [
      {
        id: 'bill-gym',
        name: 'Gym Membership',
        amount: 44.99,
        dueDay: 17,
        period: 'Monthly',
        accountId: 'acc-bills-test',
        splits: { 'person-gym-credit': 50 }
      }
    ],
    fundingGoals: [
      {
        id: 'goal-gym',
        contributorId: 'person-gym-credit',
        accountId: 'acc-bills-test',
        name: 'Gym Credit Bills',
        amountPerPay: 11.25
      }
    ],
    transactions: [
      { id: 't-dec14', accountId: 'acc-bills-test', personId: 'person-gym-credit', date: '2026-12-14', amount: 11.25, description: 'Gym Credit' }
    ],
    dailyMatrix: {
      'acc-bills-test_2026-12_14_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-01_2_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-01_16_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-02_2_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-02_16_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-03_2_credit_person-gym-credit': 11.25,
      'acc-bills-test_2027-03_16_credit_person-gym-credit': 11.25
    },
    lineItems: []
  });

  it('migrates Gym Credit to Semi-Monthly, removes wrong 2nd/16th future cells, preserves locked actuals and allocations', () => {
    const fixture = buildGymFixture();
    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(fixture, { todayStr: '2026-12-29' });
    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
    assert.equal(details.v12.gymUpdated, true);
    assert.equal(details.v12.removedProjectionsCount, 6);

    const gym = migrated.people.find(p => p.id === 'person-gym-credit');
    assert.equal(gym.payFrequency, 'semi-monthly');
    assert.equal(gym.payDay1, 15);
    assert.equal(gym.payDay2, 'last');
    assert.equal(gym.businessDayAdjustment, 'prior');
    assert.equal(gym.postingOffsetBusinessDays, -1);
    assert.equal(gym.netPerPay, 11.25);

    // Monthly income for semi-monthly is exactly $22.50 (not $24.38)
    assert.equal(round2(gym.netPerPay * 2), 22.50);
    // Funding goal allocation preserved unchanged
    assert.equal(migrated.fundingGoals[0].amountPerPay, 11.25);
    assert.equal(migrated.fundingGoals[0].accountId, 'acc-bills-test');

    // Locked actual Dec 14 preserved, wrong Jan/Feb/Mar 2nd & 16th removed
    assert.equal(migrated.dailyMatrix['acc-bills-test_2026-12_14_credit_person-gym-credit'], 11.25);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-01_2_credit_person-gym-credit'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-01_16_credit_person-gym-credit'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-02_2_credit_person-gym-credit'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-02_16_credit_person-gym-credit'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-03_2_credit_person-gym-credit'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills-test_2027-03_16_credit_person-gym-credit'], undefined);

    // Bills Checking interest default is disabled / 0% APY
    const billsAcc = migrated.accounts[0];
    assert.equal(billsAcc.interestSettings.enabled, false);
    assert.equal(billsAcc.interestSettings.apyPercent, 0);

    // Ledger simulation in Dec 2026 shows Dec 14 actual ($11.25) + Dec 30 projected ($11.25) = +$22.50
    const dec13 = calculateRunningBalanceAsOf({ targetAccountId: 'acc-bills-test', targetDate: '2026-12-13', metadataState: migrated, dailyMatrix: migrated.dailyMatrix, transactions: migrated.transactions, todayStr: '2026-12-29' });
    const dec14 = calculateRunningBalanceAsOf({ targetAccountId: 'acc-bills-test', targetDate: '2026-12-14', metadataState: migrated, dailyMatrix: migrated.dailyMatrix, transactions: migrated.transactions, todayStr: '2026-12-29' });
    const dec29 = calculateRunningBalanceAsOf({ targetAccountId: 'acc-bills-test', targetDate: '2026-12-29', metadataState: migrated, dailyMatrix: migrated.dailyMatrix, transactions: migrated.transactions, todayStr: '2026-12-29' });
    const dec30 = calculateRunningBalanceAsOf({ targetAccountId: 'acc-bills-test', targetDate: '2026-12-30', metadataState: migrated, dailyMatrix: migrated.dailyMatrix, transactions: migrated.transactions, todayStr: '2026-12-29' });
    assert.equal(round2(dec14 - dec13), 11.25);
    assert.equal(round2(dec30 - dec29), 11.25);

    // Idempotent second run
    const second = migrateGymCreditAndInterestDefaults(migrated, { todayStr: '2026-12-29' });
    assert.equal(second.gymUpdated, false);
    assert.equal(second.removedProjectionsCount, 0);
    assert.equal(second.accountsWithInterestDefaults, 0);
  });

  it('replaces scheduled Gym Credit projection when actual credit arrives early (no double count)', () => {
    const fixture = buildGymFixture();
    const { budget: migrated } = runBudgetMigrations(fixture, { todayStr: '2026-12-29' });
    const importRes = processSpreadsheetImport({
      namespaces: { transactions: true },
      strategies: { transactions: 'merge' },
      data: {
        targetAccountId: 'acc-bills-test',
        transactions: [
          { id: 't-dec29', accountId: 'acc-bills-test', personId: 'person-gym-credit', date: '2026-12-29', amount: 11.25, description: 'Gym Credit' }
        ]
      },
      metadataState: migrated,
      dailyMatrix: migrated.dailyMatrix,
      transactions: migrated.transactions,
      lineItems: []
    });
    assert.equal(importRes.dailyMatrix['acc-bills-test_2026-12_29_credit_person-gym-credit'], 11.25);
    assert.equal(importRes.dailyMatrix['acc-bills-test_2026-12_30_credit_person-gym-credit'], 0);
  });
});

describe('3. Automatic per-account Interest calculation, scheduling, and overrides', () => {
  it('computes APY 0.01% actual/365 with half-up cent rounding, zero, and negative balances', () => {
    assert.equal(roundHalfUp2(0.015), 0.02);
    assert.equal(roundHalfUp2(0.0149), 0.01);
    assert.equal(roundHalfUp2(1.005), 1.01);
    assert.equal(Object.is(roundHalfUp2(-0), -0), false);

    // $1,500 avg * 0.0001 * 31/365 = 0.012739... -> $0.01
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 1500, apyPercent: 0.01, accrualDays: 31 }), 0.01);
    // $2,000 avg * 0.0001 * 31/365 = 0.016986... -> $0.02
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 2000, apyPercent: 0.01, accrualDays: 31 }), 0.02);
    // $10,000 avg * 0.0001 * 31/365 = 0.084931... -> $0.08
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 10000, apyPercent: 0.01, accrualDays: 31 }), 0.08);
    // Zero and negative average balance yield $0.00
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 0, apyPercent: 0.01, accrualDays: 31 }), 0);
    assert.equal(computeEstimatedInterest({ avgDailyBalance: -500, apyPercent: 0.01, accrualDays: 31 }), 0);
  });

  it('computes Mortgage nominal 15th prior biz day and HOA last biz day dates accurately', () => {
    const mtgDefaults = getDefaultInterestSettingsForAccount({ id: 'acc-mortgage', name: 'USAA Mortgage Checking' });
    const hoaDefaults = getDefaultInterestSettingsForAccount({ id: 'acc-hoa', name: 'USAA HOA Savings' });
    const billsDefaults = getDefaultInterestSettingsForAccount({ id: 'acc-bills', name: 'USAA Bills Checking' });

    assert.equal(mtgDefaults.enabled, true);
    assert.equal(mtgDefaults.apyPercent, 0.01);
    assert.equal(hoaDefaults.enabled, true);
    assert.equal(hoaDefaults.apyPercent, 0.01);
    assert.equal(billsDefaults.enabled, false);
    assert.equal(billsDefaults.apyPercent, 0);

    // Mortgage Dec 2026: 15th (Tue), Jan 2027: 15th (Fri), Feb 2026: 13th (Fri), Aug 2026: 14th (Fri)
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgDefaults, 2026, 1)), '2026-02-13');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgDefaults, 2026, 7)), '2026-08-14');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgDefaults, 2026, 11)), '2026-12-15');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgDefaults, 2027, 0)), '2027-01-15');

    // HOA Dec 2026: Dec 31 (Thu), Jan 2027: Jan 29 (Fri)
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaDefaults, 2026, 11)), '2026-12-31');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaDefaults, 2027, 0)), '2027-01-29');

    // Accrual periods
    const mtgDecPeriod = getInterestAccrualPeriodForMonth(mtgDefaults, 2026, 11);
    assert.equal(mtgDecPeriod.startIso, '2026-11-14');
    assert.equal(mtgDecPeriod.endIso, '2026-12-15');
    assert.equal(mtgDecPeriod.days, 32);

    const hoaDecPeriod = getInterestAccrualPeriodForMonth(hoaDefaults, 2026, 11);
    assert.equal(hoaDecPeriod.startIso, '2026-12-01');
    assert.equal(hoaDecPeriod.endIso, '2026-12-31');
    assert.equal(hoaDecPeriod.days, 31);
  });

  it('replaces Mortgage Dec 15 estimate when late Dec 21 actual posts (zero double count) and preserves locked actuals', () => {
    const mtgAcc = {
      id: 'acc-mortgage',
      name: 'USAA Mortgage Checking',
      type: 'checking',
      startingBalance: 2000,
      extraStartingBalance: 0,
      enableExtraSavings: false,
      startDate: '2026-11-01',
      ledgerMode: 'import',
      interestSettings: getDefaultInterestSettingsForAccount({ name: 'USAA Mortgage Checking' })
    };
    const dailyMatrix = {
      'acc-mortgage_2026-11_13_interest_amount': 0.03,
      'acc-mortgage_2026-12_21_interest_amount': 0.03
    };
    const budget = { accounts: [mtgAcc], people: [], bills: [], transactions: [], lineItems: [], dailyMatrix };

    // Dec 15 is suppressed by Dec 21 actual (+6 days <= 10-day window)
    const win = findActualInterestInWindow({
      accountId: mtgAcc.id,
      creditIso: '2026-12-15',
      dailyMatrix,
      transactions: [],
      windowDays: 10
    });
    assert.equal(win.hasActual, true);
    assert.equal(win.matchedDate, '2026-12-21');
    assert.equal(win.amount, 0.03);

    const decRows = buildAccountLedgerRows({
      accountId: mtgAcc.id,
      fromIso: '2026-12-01',
      toIso: '2026-12-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix
    });
    const dec15Row = decRows.find(r => r.date === '2026-12-15');
    const dec21Row = decRows.find(r => r.date === '2026-12-21');
    assert.equal(dec15Row.interest_cents, 0);
    assert.equal(dec15Row.interest_status, 'paid_other_day');
    assert.equal(dec21Row.interest_cents, 3);
    assert.equal(dec21Row.interest_status, 'actual');

    // Locked Nov 13 actual preserved exactly
    const nov13Res = resolveAccountInterestForDate({
      account: mtgAcc,
      year: 2026,
      month: 10,
      day: 13,
      dailyMatrix,
      isLockedDay: true,
      todayStr: '2026-12-29'
    });
    assert.equal(nov13Res.amount, 0.03);
    assert.equal(nov13Res.status, 'actual');
    assert.equal(nov13Res.isEstimated, false);

    // Jan 15 2027 projects estimated interest in Reg (no double count, Reg+Extra=Total)
    // Actual Dec 21 posting resets Jan accrual period to 2026-12-22..2027-01-15 (25d -> $2000 * 0.0001 * 25/365 = 0.0137 -> 1 cent)
    const janRows = buildAccountLedgerRows({
      accountId: mtgAcc.id,
      fromIso: '2027-01-01',
      toIso: '2027-01-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix
    });
    const jan15Row = janRows.find(r => r.date === '2027-01-15');
    assert.equal(jan15Row.interest_cents, 1);
    assert.equal(jan15Row.interest_status, 'estimated');
    assert.equal(jan15Row.interest_is_estimated, true);
    assert.equal(jan15Row.reg_plus_extra_equals_total_end, true);
  });

  it('projects HOA Dec 31 2026 and Jan 29 2027 and exposes interest settings in MUSE API handlers', async () => {
    const hoaAcc = {
      id: 'acc-hoa',
      name: 'USAA HOA Savings',
      type: 'savings',
      startingBalance: 2000,
      extraStartingBalance: 0,
      enableExtraSavings: false,
      startDate: '2026-11-01',
      ledgerMode: 'import',
      interestSettings: getDefaultInterestSettingsForAccount({ name: 'USAA HOA Savings' })
    };
    const budget = {
      accounts: [hoaAcc],
      people: [],
      bills: [],
      transactions: [],
      lineItems: [],
      dailyMatrix: { 'acc-hoa_2026-11_30_interest_amount': 0.02 }
    };

    const decRows = buildAccountLedgerRows({
      accountId: hoaAcc.id,
      fromIso: '2026-12-01',
      toIso: '2026-12-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    const dec31 = decRows.find(r => r.date === '2026-12-31');
    assert.equal(dec31.interest_cents, 2);
    assert.equal(dec31.interest_status, 'estimated');

    const janRows = buildAccountLedgerRows({
      accountId: hoaAcc.id,
      fromIso: '2027-01-01',
      toIso: '2027-01-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    const jan29 = janRows.find(r => r.date === '2027-01-29');
    assert.equal(jan29.interest_cents, 2);
    assert.equal(jan29.interest_status, 'estimated');

    const accRes = await handleAccounts({ budget });
    const accBody = await accRes.json();
    assert.equal(accBody.accounts[0].interest_settings.enabled, true);
    assert.equal(accBody.accounts[0].interest_settings.apy_percent, 0.01);
    assert.equal(accBody.accounts[0].interest_settings.schedule_type, 'last_business_day');
    assert.equal(typeof accBody.accounts[0].interest_settings.next_estimated_cents, 'number');

    const dashRes = await handleDashboard({ budget, query: new URLSearchParams('month=2026-12&today=2026-12-29') });
    const dashBody = await dashRes.json();
    assert.equal(dashBody.accounts[0].interest_settings.next_credit_date, '2026-12-31');
    assert.equal(dashBody.accounts[0].interest_settings.next_estimated_cents, 2);
  });

  it('opt-in runtime default keeps legacy accounts without interestSettings disabled', () => {
    const legacy = { id: 'acc-mortgage-legacy', name: 'Mortgage Legacy' };
    const cfg = resolveAccountInterestConfig(legacy);
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.apyPercent, 0);
  });
});

describe('4. Interest header history tooltip parity & accessibility', () => {
  const tooltipSrc = fs.readFileSync(path.join(__dirname, '../src/components/ColumnHeaderHoverTooltip.jsx'), 'utf8');
  const ledgerSrc = fs.readFileSync(path.join(__dirname, '../src/components/LedgerView.jsx'), 'utf8');

  it('returns sorted YTD and recent actual interest activity without fake history', () => {
    const dailyMatrix = {
      'acc-mortgage_2026-10_15_interest_amount': 0.02,
      'acc-mortgage_2026-11_13_interest_amount': 0.03,
      'acc-mortgage_2026-12_21_interest_amount': 0.03,
      'acc-bills_2026-11_30_interest_amount': 0.00
    };
    const mtgRecent = getInterestRecentTransactions({
      dailyMatrix,
      transactions: [],
      selectedAccountId: 'acc-mortgage',
      asOfDate: '2026-12-29',
      limit: 10
    });
    assert.equal(mtgRecent.length, 3);
    assert.equal(mtgRecent[0].date, '2026-12-21');
    assert.equal(mtgRecent[0].amount, 0.03);

    const billsRecent = getInterestRecentTransactions({
      dailyMatrix,
      transactions: [],
      selectedAccountId: 'acc-bills',
      asOfDate: '2026-12-29',
      limit: 10
    });
    assert.equal(billsRecent.length, 0);

    const mtgYtd = getAccountInterestYtd({
      accountId: 'acc-mortgage',
      year: 2026,
      dailyMatrix,
      transactions: [],
      asOfIso: '2026-12-29'
    });
    assert.equal(mtgYtd, 0.08);
  });

  it('exposes accessible tooltip, Escape close, aliases, schedule, APY, next date/estimate, and YTD in UI components', () => {
    assert.ok(tooltipSrc.includes("DEFAULT_INTEREST_HEADER_ALIASES = ['Interest Paid', 'Interest Earned', 'Interest Credit']"));
    assert.ok(tooltipSrc.includes('role="tooltip"'));
    assert.ok(tooltipSrc.includes("if (e.key === 'Escape')"));
    assert.ok(tooltipSrc.includes('Statement Aliases'));
    assert.ok(tooltipSrc.includes('Recent Activity'));
    assert.ok(tooltipSrc.includes('Next Expected'));
    assert.ok(tooltipSrc.includes('Next Estimate'));
    assert.ok(tooltipSrc.includes('YTD Total'));
    assert.ok(tooltipSrc.includes('Auto-interest is turned off for this account'));
    assert.ok(tooltipSrc.includes('No interest recorded'));

    assert.ok(ledgerSrc.includes('Interest history,'));
    assert.ok(ledgerSrc.includes('routes to Reg'));
    assert.ok(ledgerSrc.includes("aria-describedby={hoveredHeader?.type === 'interest' ? 'interest-header-tooltip' : undefined}"));
    assert.ok(ledgerSrc.includes('onFocus='));
    assert.ok(ledgerSrc.includes('onBlur='));
    assert.ok(ledgerSrc.includes("if (e.key === 'Escape')"));
    assert.ok(describeInterestSchedule(getDefaultInterestSettingsForAccount({ name: 'Mortgage' })).includes('15th'));
  });
});

describe('5. V13 Per-Account Posting Schedule, Preceding-Friday Roll, Accrual Reset & Validation', () => {
  it('matches all 18 Mortgage 15th bank actual dates (2025-07 to 2026-12)', () => {
    const mtg = getDefaultInterestSettingsForAccount({ id: 'acc-mortgage', name: 'USAA Mortgage Checking' });
    assert.equal(mtg.businessDayAdjustment, 'preceding_friday');
    const expected = [
      '2025-07-15', '2025-08-15', '2025-09-15', '2025-10-15', '2025-11-14', '2025-12-15',
      '2026-01-15', '2026-02-13', '2026-03-13', '2026-04-15', '2026-05-15', '2026-06-15',
      '2026-07-15', '2026-08-14', '2026-09-15', '2026-10-15', '2026-11-13', '2026-12-15'
    ];
    for (let i = 0; i < expected.length; i++) {
      const d = new Date(2025, 6 + i, 1);
      assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtg, d.getFullYear(), d.getMonth())), expected[i]);
    }
  });

  it('matches all 18 HOA month-end bank actual dates (2025-06 to 2026-11)', () => {
    const hoa = getDefaultInterestSettingsForAccount({ id: 'acc-hoa', name: 'USAA HOA Savings' });
    assert.equal(hoa.businessDayAdjustment, 'preceding_friday');
    const expected = [
      '2025-06-30', '2025-07-31', '2025-08-29', '2025-09-30', '2025-10-31', '2025-11-28',
      '2025-12-31', '2026-01-30', '2026-02-27', '2026-03-31', '2026-04-30', '2026-05-29',
      '2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30', '2026-10-30', '2026-11-30'
    ];
    for (let i = 0; i < expected.length; i++) {
      const d = new Date(2025, 5 + i, 1);
      assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoa, d.getFullYear(), d.getMonth())), expected[i]);
    }
  });

  it('distinguishes preceding_friday (weekend-only) from prior (Fed holiday) and respects businessDayAdjustment on month-end', () => {
    const mtgFri = { scheduleType: 'monthly_day', nominalDay: 15, businessDayAdjustment: 'preceding_friday' };
    const mtgPrior = { scheduleType: 'monthly_day', nominalDay: 15, businessDayAdjustment: 'prior' };
    // 2027-02-15 is Presidents Day (Monday)
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgFri, 2027, 1)), '2027-02-15');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(mtgPrior, 2027, 1)), '2027-02-12');

    const hoaFri = { scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'preceding_friday' };
    const hoaPrior = { scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'prior' };
    const hoaNone = { scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'none' };
    const hoaNext = { scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'next' };
    // 2027-05-31 is Memorial Day (Monday)
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaFri, 2027, 4)), '2027-05-31');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaPrior, 2027, 4)), '2027-05-28');
    // 2027-02-28 is Sunday
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaNone, 2027, 1)), '2027-02-28');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaNext, 2027, 1)), '2027-03-01');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(hoaFri, 2027, 1)), '2027-02-26');
    // Schedule labels reflect adjustment rule
    assert.equal(describeInterestSchedule({ enabled: true, ...hoaNone }), 'Last calendar day of month');
    assert.equal(describeInterestSchedule({ enabled: true, ...hoaFri }), 'Last day of month (preceding Friday)');
    assert.equal(describeInterestSchedule({ enabled: true, ...hoaPrior }), 'Last business day of month');
    assert.equal(describeInterestSchedule({ enabled: true, ...hoaNext }), 'Last day of month (next business day)');
  });

  it('clamps February short months properly across non-leap 2027 and leap 2024/2028', () => {
    const lastFri = { scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'preceding_friday' };
    const day31None = { scheduleType: 'monthly_day', nominalDay: 31, businessDayAdjustment: 'none' };
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(lastFri, 2027, 1)), '2027-02-26');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(day31None, 2027, 1)), '2027-02-28');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(lastFri, 2028, 1)), '2028-02-29');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(day31None, 2028, 1)), '2028-02-29');
    assert.equal(formatLocalIso(getInterestCreditDateForMonth(lastFri, 2024, 1)), '2024-02-29');
  });

  it('resets accrual period start to day after off-schedule actual posting date', () => {
    const cfg = getDefaultInterestSettingsForAccount({ name: 'Mortgage Checking' });
    const dailyMatrix = {
      'acc-mortgage_2026-12_21_interest_amount': 0.03
    };
    const janPeriod = getInterestAccrualPeriodForMonth(cfg, 2027, 0, {
      accountId: 'acc-mortgage',
      dailyMatrix,
      transactions: []
    });
    assert.equal(janPeriod.priorCreditIso, '2026-12-21');
    assert.equal(janPeriod.startIso, '2026-12-22');
    assert.equal(janPeriod.endIso, '2027-01-15');
    assert.equal(janPeriod.days, 25);

    // Suppressed zero falls back to scheduled prior date (2026-12-15)
    const suppressedMatrix = {
      'acc-mortgage_2026-12_15_interest_amount': 0
    };
    const janFallback = getInterestAccrualPeriodForMonth(cfg, 2027, 0, {
      accountId: 'acc-mortgage',
      dailyMatrix: suppressedMatrix,
      transactions: []
    });
    assert.equal(janFallback.priorCreditIso, '2026-12-15');
    assert.equal(janFallback.startIso, '2026-12-16');
    assert.equal(janFallback.days, 31);
  });

  it('computes apy_daily_compound vs apr_linear accurately', () => {
    // At 0.01% APY, both produce identical rounded cents
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 1500, apyPercent: 0.01, accrualDays: 31, rateBasis: 'apy_daily_compound' }), 0.01);
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 1500, apyPercent: 0.01, accrualDays: 31, rateBasis: 'apr_linear' }), 0.01);
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 2000, apyPercent: 0.01, accrualDays: 31, rateBasis: 'apy_daily_compound' }), 0.02);
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 2000, apyPercent: 0.01, accrualDays: 31, rateBasis: 'apr_linear' }), 0.02);
    // At 4.00% APY over 31 days on $5,000, APY daily compound = $16.68 vs APR linear = $16.99
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 5000, apyPercent: 4.0, accrualDays: 31, rateBasis: 'apy_daily_compound' }), 16.68);
    assert.equal(computeEstimatedInterest({ avgDailyBalance: 5000, apyPercent: 4.0, accrualDays: 31, rateBasis: 'apr_linear' }), 16.99);
  });

  it('validates account.interestSettings in worker payload validator', () => {
    const base = { accounts: [{ id: 'acc-1', name: 'Checking', interestSettings: { enabled: true, apyPercent: 0.01, scheduleType: 'monthly_day', nominalDay: 15, businessDayAdjustment: 'preceding_friday', rateBasis: 'apy_daily_compound', accrualResetMode: 'actual_or_scheduled', actualMatchWindowDays: 10 } }] };
    assert.equal(validateBudgetPayloadDetailed(base).valid, true);

    const negApy = { accounts: [{ id: 'acc-1', interestSettings: { apyPercent: -0.5 } }] };
    assert.equal(validateBudgetPayloadDetailed(negApy).valid, false);

    const badSched = { accounts: [{ id: 'acc-1', interestSettings: { scheduleType: 'weekly' } }] };
    assert.equal(validateBudgetPayloadDetailed(badSched).valid, false);

    const badDay = { accounts: [{ id: 'acc-1', interestSettings: { nominalDay: 32 } }] };
    assert.equal(validateBudgetPayloadDetailed(badDay).valid, false);

    const badAdj = { accounts: [{ id: 'acc-1', interestSettings: { businessDayAdjustment: 'invalid' } }] };
    assert.equal(validateBudgetPayloadDetailed(badAdj).valid, false);

    const badWin = { accounts: [{ id: 'acc-1', interestSettings: { actualMatchWindowDays: 25 } }] };
    assert.equal(validateBudgetPayloadDetailed(badWin).valid, false);
  });
});
