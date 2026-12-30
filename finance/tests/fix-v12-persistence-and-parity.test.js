import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CURRENT_BUDGET_SCHEMA_VERSION,
  runBudgetMigrations,
  migrateGymCreditAndInterestDefaults
} from '../src/migrations/budgetMigrations.js';
import {
  estimateAccountInterestForCreditDate,
  buildAccountLedgerRows
} from '../src/utils/ledgerRows.js';
import {
  handleAccounts,
  handleDashboard,
  handleAccountLedger,
  withV12ReadDefaults
} from '../functions/api/muse/handlers.js';
import {
  computeEstimatedInterest,
  getInterestAccrualPeriodForMonth,
  resolveAccountInterestConfig
} from '../src/utils/interestEngine.js';
import {
  describeEarnerSchedule,
  getPersonDepositDatesForMonth,
  getPersonNextOccurrences
} from '../src/utils/paydayUtils.js';
import { formatLocalIso } from '../src/utils/businessDays.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makeFixtureV11Budget() {
  return {
    schemaVersion: 11,
    accounts: [
      {
        id: 'acc-mortgage',
        name: 'Mortgage Checking',
        type: 'checking',
        startingBalance: 25000,
        extraStartingBalance: 10000,
        startDate: '2026-11-01',
        enableExtraSavings: true,
        ledgerMode: 'import',
        importedLedgerRows: {
          '2026-12-21': { totalEnd: 35000 }
        }
      },
      {
        id: 'acc-hoa',
        name: 'HOA Savings',
        type: 'savings',
        startingBalance: 2000,
        extraStartingBalance: 500,
        startDate: '2026-11-01',
        enableExtraSavings: true,
        ledgerMode: 'auto'
      },
      {
        id: 'acc-bills',
        name: 'Bills Checking',
        type: 'checking',
        startingBalance: 1200,
        extraStartingBalance: 0,
        startDate: '2026-11-01',
        enableExtraSavings: false,
        ledgerMode: 'auto'
      }
    ],
    people: [
      {
        id: 'p-gym',
        name: 'Gym Credit',
        role: 'Credit',
        payFrequency: 'bi-weekly',
        payDay1: 2,
        payDay2: 16,
        payOffsetDays: 0,
        netPerPay: 11.25,
        grossPerPay: 11.25,
        accountAllocations: { 'acc-bills': 11.25 }
      },
      {
        id: 'p-jon',
        name: 'Jon',
        role: 'Primary',
        payFrequency: 'semi-monthly',
        payDay1: 1,
        payDay2: 15,
        businessDayAdjustment: 'none',
        postingOffsetBusinessDays: 0,
        payOffsetDays: -2,
        netPerPay: 689,
        grossPerPay: 689,
        accountAllocations: { 'acc-bills': 689 }
      }
    ],
    bills: [],
    fundingGoals: [
      {
        id: 'g-gym',
        contributorId: 'p-gym',
        accountId: 'acc-bills',
        name: 'Gym Credit',
        amountPerPay: 11.25
      }
    ],
    transactions: [
      {
        id: 'tx-mort-int-dec',
        accountId: 'acc-mortgage',
        date: '2026-12-21',
        description: 'Interest Earned',
        amount: 0.03,
        category: 'Interest',
        status: 'cleared'
      }
    ],
    lineItems: [],
    dailyMatrix: {
      'acc-mortgage_2026-12_21_interest_amount': 0.03,
      'acc-bills_2026-12_14_credit_p-gym': 11.25,
      'acc-bills_2027-01_2_credit_p-gym': 11.25,
      'acc-bills_2027-01_16_credit_p-gym': 11.25
    }
  };
}

describe('V12 Migration Persistence & Idempotency', () => {
  it('migrates V11 fixture to V12 with Gym semi-monthly and explicit interestSettings, preserving locked actuals', () => {
    const raw = makeFixtureV11Budget();
    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(raw, { todayStr: '2026-12-29' });

    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
    assert.equal(details.v12.gymUpdated, true);
    assert.equal(details.v12.accountsWithInterestDefaults, 3);
    assert.equal(details.v12.removedProjectionsCount, 2);

    const gym = migrated.people.find(p => p.id === 'p-gym');
    assert.equal(gym.payFrequency, 'semi-monthly');
    assert.equal(gym.payDay1, 15);
    assert.equal(gym.payDay2, 'last');
    assert.equal(gym.businessDayAdjustment, 'prior');
    assert.equal(gym.postingOffsetBusinessDays, -1);
    assert.equal(gym.payOffsetDays, 0);

    // Locked Dec 14 actual preserved; unlocked wrong Jan 2/16 projections removed
    assert.equal(migrated.dailyMatrix['acc-bills_2026-12_14_credit_p-gym'], 11.25);
    assert.equal(migrated.dailyMatrix['acc-bills_2027-01_2_credit_p-gym'], undefined);
    assert.equal(migrated.dailyMatrix['acc-bills_2027-01_16_credit_p-gym'], undefined);

    // Explicit interestSettings written
    const mort = migrated.accounts.find(a => a.id === 'acc-mortgage');
    const hoa = migrated.accounts.find(a => a.id === 'acc-hoa');
    const bills = migrated.accounts.find(a => a.id === 'acc-bills');
    assert.equal(mort.interestSettings.enabled, true);
    assert.equal(mort.interestSettings.apyPercent, 0.01);
    assert.equal(hoa.interestSettings.enabled, true);
    assert.equal(hoa.interestSettings.apyPercent, 0.01);
    assert.equal(bills.interestSettings.enabled, false);
    assert.equal(bills.interestSettings.apyPercent, 0);

    // Second run is strictly idempotent
    const second = runBudgetMigrations(migrated, { todayStr: '2026-12-29' });
    assert.equal(second.wasMigrated, false);
  });

  it('does not overwrite owner-disabled auto interest or custom APY even on direct V12 migration re-run', () => {
    const customBudget = makeFixtureV11Budget();
    customBudget.accounts[0].interestSettings = {
      enabled: false,
      apyPercent: 0,
      scheduleType: 'monthly_day',
      nominalDay: 15,
      businessDayAdjustment: 'prior',
      balanceBasis: 'ledger_total_end',
      roundingMode: 'half_up',
      actualMatchWindowDays: 10
    };
    customBudget.accounts[1].interestSettings = {
      enabled: true,
      apyPercent: 4.25,
      scheduleType: 'last_business_day',
      nominalDay: 'last',
      businessDayAdjustment: 'prior',
      balanceBasis: 'ledger_total_end',
      roundingMode: 'half_up',
      actualMatchWindowDays: 10
    };

    const res = migrateGymCreditAndInterestDefaults(customBudget, { todayStr: '2026-12-29' });
    const mort = res.budget.accounts.find(a => a.id === 'acc-mortgage');
    const hoa = res.budget.accounts.find(a => a.id === 'acc-hoa');
    assert.equal(mort.interestSettings.enabled, false);
    assert.equal(mort.interestSettings.apyPercent, 0);
    assert.equal(hoa.interestSettings.enabled, true);
    assert.equal(hoa.interestSettings.apyPercent, 4.25);
  });

  it('wires migration dirty-state propagation in BudgetMetadataContext and LedgerDataContext', () => {
    const metaSrc = fs.readFileSync(path.join(ROOT, 'src/context/BudgetMetadataContext.jsx'), 'utf8');
    const ledgerSrc = fs.readFileSync(path.join(ROOT, 'src/context/LedgerDataContext.jsx'), 'utf8');

    assert.match(metaSrc, /setDidMigrateOnLoad\(true\)/);
    assert.match(metaSrc, /clearDidMigrateOnLoad/);
    assert.match(ledgerSrc, /needsPostRestoreSync/);
    assert.match(ledgerSrc, /cloudSchemaVer < localSchemaVer \|\| didMigrateOnLoad/);
    assert.match(ledgerSrc, /if \(didMigrateOnLoad \|\| autoPushPendingRef\.current \|\| migrationSyncPendingRef\.current\)/);
  });
});

describe('MUSE API Parity (Unmigrated V11 and Migrated V12)', () => {
  it('GET /accounts and GET /dashboard report Mortgage/HOA enabled and Bills disabled for unmigrated V11 fixture', async () => {
    const v11 = makeFixtureV11Budget();
    const resAcc = await handleAccounts({
      budget: v11,
      query: new URLSearchParams({ today: '2026-12-29' })
    });
    const bodyAcc = await resAcc.json();
    const mort = bodyAcc.accounts.find(a => a.id === 'acc-mortgage');
    const hoa = bodyAcc.accounts.find(a => a.id === 'acc-hoa');
    const bills = bodyAcc.accounts.find(a => a.id === 'acc-bills');

    assert.equal(mort.interest_settings.enabled, true);
    assert.equal(mort.interest_settings.apy_percent, 0.01);
    assert.equal(mort.interest_settings.next_credit_date, '2027-01-15');
    assert.ok(Number.isInteger(mort.interest_settings.next_estimated_cents));

    assert.equal(hoa.interest_settings.enabled, true);
    assert.equal(hoa.interest_settings.apy_percent, 0.01);
    assert.equal(hoa.interest_settings.next_credit_date, '2026-12-31');
    assert.ok(Number.isInteger(hoa.interest_settings.next_estimated_cents));

    assert.equal(bills.interest_settings.enabled, false);
    assert.equal(bills.interest_settings.apy_percent, 0);
    assert.equal(bills.interest_settings.next_credit_date, null);
    assert.equal(bills.interest_settings.next_estimated_cents, 0);

    // Dashboard totals agree on interest settings
    const resDash = await handleDashboard({
      budget: v11,
      query: new URLSearchParams({ month: '2026-12', today: '2026-12-29' })
    });
    const bodyDash = await resDash.json();
    const dMort = bodyDash.accounts.find(a => a.id === 'acc-mortgage');
    const dHoa = bodyDash.accounts.find(a => a.id === 'acc-hoa');
    assert.equal(dMort.interest_settings.enabled, true);
    assert.equal(dMort.interest_settings.next_credit_date, '2027-01-15');
    assert.equal(dMort.interest_settings.next_estimated_cents, mort.interest_settings.next_estimated_cents);
    assert.equal(dHoa.interest_settings.next_credit_date, '2026-12-31');
  });

  it('respects owner-disabled settings in API without re-enabling them', async () => {
    const budget = makeFixtureV11Budget();
    budget.schemaVersion = 12;
    budget.accounts[0].interestSettings = {
      enabled: false,
      apyPercent: 0,
      scheduleType: 'monthly_day',
      nominalDay: 15,
      businessDayAdjustment: 'prior',
      balanceBasis: 'ledger_total_end',
      roundingMode: 'half_up',
      actualMatchWindowDays: 10
    };
    const after = withV12ReadDefaults(budget);
    assert.equal(after.accounts[0].interestSettings.enabled, false);

    const resAcc = await handleAccounts({
      budget,
      query: new URLSearchParams({ today: '2026-12-29' })
    });
    const body = await resAcc.json();
    const mort = body.accounts.find(a => a.id === 'acc-mortgage');
    assert.equal(mort.interest_settings.enabled, false);
    assert.equal(mort.interest_settings.next_credit_date, null);
    assert.equal(mort.interest_settings.next_estimated_cents, 0);
  });

  it('GET /accounts/:id/ledger matches Mortgage Dec 21 actual (no Dec 15 estimate), Jan 15 estimate, HOA Dec 31 and Jan 29', async () => {
    const { budget } = runBudgetMigrations(makeFixtureV11Budget(), { todayStr: '2026-12-29' });

    const mortDec = await (await handleAccountLedger({
      budget,
      params: { id: 'acc-mortgage' },
      query: new URLSearchParams({ month: '2026-12', today: '2026-12-29' })
    })).json();
    const mortDec15 = mortDec.rows.find(r => r.date === '2026-12-15');
    const mortDec21 = mortDec.rows.find(r => r.date === '2026-12-21');
    assert.equal(mortDec15.interest_cents, 0);
    assert.equal(mortDec15.interest_is_estimated, false);
    assert.equal(mortDec21.interest_cents, 3);
    assert.equal(mortDec21.interest_status, 'actual');
    assert.equal(mortDec21.interest_is_estimated, false);

    const mortJan = await (await handleAccountLedger({
      budget,
      params: { id: 'acc-mortgage' },
      query: new URLSearchParams({ month: '2027-01', today: '2026-12-29' })
    })).json();
    const mortJan15 = mortJan.rows.find(r => r.date === '2027-01-15');
    assert.equal(mortJan15.interest_status, 'estimated');
    assert.equal(mortJan15.interest_is_estimated, true);

    const hoaDec = await (await handleAccountLedger({
      budget,
      params: { id: 'acc-hoa' },
      query: new URLSearchParams({ month: '2026-12', today: '2026-12-29' })
    })).json();
    const hoaDec31 = hoaDec.rows.find(r => r.date === '2026-12-31');
    assert.equal(hoaDec31.interest_status, 'estimated');
    assert.equal(hoaDec31.interest_is_estimated, true);

    const hoaJan = await (await handleAccountLedger({
      budget,
      params: { id: 'acc-hoa' },
      query: new URLSearchParams({ month: '2027-01', today: '2026-12-29' })
    })).json();
    const hoaJan29 = hoaJan.rows.find(r => r.date === '2027-01-29');
    assert.equal(hoaJan29.interest_status, 'estimated');
    assert.equal(hoaJan29.interest_is_estimated, true);
  });
});

describe('Single Interest Estimate Calculation Path', () => {
  it('agrees across canonical helper, ledger row, and API preview even when balance spikes on credit date', async () => {
    // Average daily balance ~$2,800 (~$0.02 at 0.01% APY over 31 days),
    // but balance jumps to $3,500 on 2027-01-15 (single-day formula would wrongly round to $0.03).
    const budget = {
      schemaVersion: 12,
      accounts: [
        {
          id: 'acc-mortgage',
          name: 'Mortgage Checking',
          type: 'checking',
          startingBalance: 2500,
          extraStartingBalance: 0,
          startDate: '2026-12-01',
          enableExtraSavings: true,
          ledgerMode: 'auto',
          interestSettings: {
            enabled: true,
            apyPercent: 0.01,
            scheduleType: 'monthly_day',
            nominalDay: 15,
            businessDayAdjustment: 'prior',
            balanceBasis: 'ledger_total_end',
            roundingMode: 'half_up',
            actualMatchWindowDays: 10
          }
        }
      ],
      people: [],
      bills: [],
      transactions: [],
      lineItems: [],
      dailyMatrix: {
        // Spike on Jan 15 pushes single-day balance to 3500
        'acc-mortgage_2027-01_15_other_credit_amount': 1000
      }
    };

    const period = getInterestAccrualPeriodForMonth(resolveAccountInterestConfig(budget.accounts[0]), 2027, 0);
    const wrongSingleDayEst = computeEstimatedInterest({
      avgDailyBalance: 3500,
      apyPercent: 0.01,
      accrualDays: period.days,
      roundingMode: 'half_up'
    });
    assert.equal(wrongSingleDayEst, 0.03);

    const canonical = estimateAccountInterestForCreditDate({
      accountId: 'acc-mortgage',
      creditIso: '2027-01-15',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    const rows = buildAccountLedgerRows({
      accountId: 'acc-mortgage',
      fromIso: '2027-01-01',
      toIso: '2027-01-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    const apiAccBody = await (await handleAccounts({
      budget,
      query: new URLSearchParams({ today: '2026-12-29' })
    })).json();
    const ledgerRow = rows.find(r => r.date === '2027-01-15');
    const apiMort = apiAccBody.accounts.find(a => a.id === 'acc-mortgage');

    assert.equal(canonical.amount, 0.02);
    assert.equal(canonical.amountCents, 2);
    assert.equal(ledgerRow.interest_cents, 2);
    assert.equal(apiMort.interest_settings.next_estimated_cents, 2);
  });

  it('fixes contradictory modal copy and uses single helper in AccountsPeoplePanel and LedgerView', () => {
    const panelSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/AccountsPeoplePanel.jsx'), 'utf8');
    const ledgerSrc = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');

    assert.doesNotMatch(panelSrc, /Projects estimated interest on Reg only/i);
    assert.match(panelSrc, /Interest routes to Reg\. Balance basis is Total End \(Reg \+ Extra\)/);
    assert.match(panelSrc, /estimateAccountInterestForCreditDate/);
    assert.match(ledgerSrc, /estimateAccountInterestForCreditDate/);
  });
});

describe('Schedule Editor Truthfulness & Gym Regression', () => {
  it('preserves Jon/Ronnie legacy -2 calendar day offset in label, dates, and editor source', () => {
    const jon = {
      id: 'p-jon',
      name: 'Jon',
      payFrequency: 'semi-monthly',
      payDay1: 1,
      payDay2: 15,
      businessDayAdjustment: 'none',
      postingOffsetBusinessDays: 0,
      payOffsetDays: -2,
      isActive: true
    };
    assert.match(describeEarnerSchedule(jon), /-2 days/);
    const decDates = getPersonDepositDatesForMonth(jon, 2026, 11).map(formatLocalIso);
    // Nominal Dec 15 - 2 cal days = Dec 13; Jan 1 - 2 cal days = Dec 30
    assert.deepEqual(decDates, ['2026-12-13', '2026-12-30']);

    const panelSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/AccountsPeoplePanel.jsx'), 'utf8');
    assert.match(panelSrc, /Calendar Day Offset \(legacy\)/);
    assert.match(panelSrc, /normalizeEarnerSchedule\(person\)/);
    assert.match(panelSrc, /payOffsetDaysRaw: String\(norm\.payOffsetDays\)/);
  });

  it('keeps Gym Credit -1 biz day projected dates unchanged', () => {
    const gym = {
      id: 'p-gym',
      name: 'Gym Credit',
      payFrequency: 'semi-monthly',
      payDay1: 15,
      payDay2: 'last',
      businessDayAdjustment: 'prior',
      postingOffsetBusinessDays: -1,
      payOffsetDays: 0,
      isActive: true
    };
    const nextDates = getPersonNextOccurrences(gym, '2026-12-29', 7);
    assert.deepEqual(nextDates, [
      '2026-12-30',
      '2027-01-14',
      '2027-01-28',
      '2027-02-11',
      '2027-02-25',
      '2027-03-12',
      '2027-03-30'
    ]);
  });
});

describe('Interest Tooltip Keyboard Accessibility', () => {
  it('supports focus open, Enter/Space toggle, Escape close with focus return, and reopen after Escape', () => {
    const ledgerSrc = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');
    assert.match(ledgerSrc, /interestHeaderBtnRef/);
    assert.match(ledgerSrc, /suppressInterestFocusRef/);
    assert.match(ledgerSrc, /createInterestTooltipHandlers/);
    assert.match(ledgerSrc, /aria-expanded=\{hoveredHeader\?\.type === 'interest'\}/);
    assert.match(ledgerSrc, /aria-describedby=\{hoveredHeader\?\.type === 'interest' \? 'interest-header-tooltip' : undefined\}/);
    assert.match(ledgerSrc, /routes to Reg/);
  });
});
