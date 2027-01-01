import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateRunningBalanceAsOf } from '../src/utils/ledgerEngine.js';
import { fmtMoney, fmtSignedMoney, fmtDebit, fmtGrid, round2 } from '../src/utils/formatters.js';
import { processSpreadsheetImport } from '../src/utils/spreadsheet.js';
import {
  migratePureInterestEntries,
  runBudgetMigrations,
  CURRENT_BUDGET_SCHEMA_VERSION
} from '../src/migrations/budgetMigrations.js';
import { isPureInterestDescription } from '../src/utils/interestClassifier.js';

function makeBaseBudget(accounts) {
  return {
    accounts,
    people: [],
    bills: [
      { id: 'bill-phone', accountId: 'acc-bills', name: 'Cell Phone Service', amount: 44.99, dueDay: 5, period: 'Monthly' },
      { id: 'bill-mort', accountId: 'acc-mortgage', name: 'Mortgage Payment', amount: 1500.00, dueDay: 1, period: 'Monthly' },
      { id: 'bill-hoa', accountId: 'acc-hoa', name: 'HOA Dues', amount: 250.00, dueDay: 15, period: 'Monthly' }
    ],
    lineItems: [],
    transactions: [],
    dailyMatrix: {}
  };
}

describe('Finance OS: Interest -> Reg, Other -> Extra, and Unified Formatter', () => {
  it('routes positive Interest credit strictly to Reg and leaves Extra unchanged', () => {
    const budget = makeBaseBudget([
      { id: 'acc-mortgage', name: 'Mortgage', startingBalance: 1000, extraStartingBalance: 500, startDate: '2026-12-01', enableExtraSavings: true }
    ]);
    budget.dailyMatrix['acc-mortgage_2026-12_10_interest_amount'] = 0.05;

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-10',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    // Mortgage payment ($1500) on 12/01 triggers deficit transfer from Extra ($500) -> Reg ends at $0, Extra at $0.
    // On 12/10, Interest ($0.05) adds to Reg only.
    assert.equal(bal.regEnding, 0.05);
    assert.equal(bal.extraEnding, 0);
    assert.equal(bal.totalEnd, round2(bal.regEnding + bal.extraEnding));
  });

  it('routes negative Interest debit strictly to Reg and leaves Extra unchanged', () => {
    const budget = makeBaseBudget([
      { id: 'acc-bills', name: 'Bills', startingBalance: 500, extraStartingBalance: 200, startDate: '2026-12-01', enableExtraSavings: true }
    ]);
    budget.dailyMatrix['acc-bills_2026-12_10_interest_amount'] = -12.50;

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-bills',
      targetDate: '2026-12-10',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    // Reg: 500 - 44.99 (bill on 12/05) - 12.50 (interest debit on 12/10) = 442.51
    assert.equal(bal.regEnding, 442.51);
    assert.equal(bal.extraEnding, 200.00);
    assert.equal(bal.totalEnd, round2(bal.regEnding + bal.extraEnding));
  });

  it('routes Other debit and Other credit strictly to Extra across Mortgage, Bills, and HOA Savings', () => {
    const accounts = [
      { id: 'acc-mortgage', name: 'Mortgage', startingBalance: 2000, extraStartingBalance: 400, startDate: '2026-12-01', enableExtraSavings: true },
      { id: 'acc-bills', name: 'Bills', startingBalance: 500, extraStartingBalance: 300, startDate: '2026-12-01', enableExtraSavings: true },
      { id: 'acc-hoa', name: 'HOA Savings', startingBalance: 800, extraStartingBalance: 250, startDate: '2026-12-01', enableExtraSavings: true }
    ];
    const budget = makeBaseBudget(accounts);
    budget.dailyMatrix = {
      'acc-mortgage_2026-12_10_other_amount': -100.00,
      'acc-mortgage_2026-12_12_other_credit_amount': 25.00,
      'acc-bills_2026-12_10_other_amount': -50.00,
      'acc-bills_2026-12_12_other_amount': 15.00,
      'acc-hoa_2026-12_10_other_amount': -40.00
    };

    const mort = calculateRunningBalanceAsOf({ targetAccountId: 'acc-mortgage', targetDate: '2026-12-20', metadataState: budget, dailyMatrix: budget.dailyMatrix, detailed: true });
    assert.equal(mort.regEnding, 500.00); // 2000 - 1500 mortgage bill (named bill stays on Reg)
    assert.equal(mort.extraEnding, 325.00); // 400 - 100 + 25
    assert.equal(mort.totalEnd, 825.00);

    const bills = calculateRunningBalanceAsOf({ targetAccountId: 'acc-bills', targetDate: '2026-12-20', metadataState: budget, dailyMatrix: budget.dailyMatrix, detailed: true });
    assert.equal(bills.regEnding, 455.01); // 500 - 44.99 phone bill (stays on Reg)
    assert.equal(bills.extraEnding, 265.00); // 300 - 50 + 15
    assert.equal(bills.totalEnd, 720.01);

    const hoa = calculateRunningBalanceAsOf({ targetAccountId: 'acc-hoa', targetDate: '2026-12-20', metadataState: budget, dailyMatrix: budget.dailyMatrix, detailed: true });
    assert.equal(hoa.regEnding, 550.00); // 800 - 250 HOA dues (stays on Reg)
    assert.equal(hoa.extraEnding, 210.00); // 250 - 40
    assert.equal(hoa.totalEnd, 760.00);
  });

  it('falls back Other to Reg when enableExtraSavings is false so no dollars disappear', () => {
    const budget = makeBaseBudget([
      { id: 'acc-basic', name: 'Basic Checking', startingBalance: 500, extraStartingBalance: 0, startDate: '2026-12-01', enableExtraSavings: false }
    ]);
    budget.dailyMatrix['acc-basic_2026-12_10_other_amount'] = -75.00;
    budget.dailyMatrix['acc-basic_2026-12_12_other_credit_amount'] = 20.00;

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-basic',
      targetDate: '2026-12-15',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    assert.equal(bal.regEnding, 445.00);
    assert.equal(bal.extraEnding, 0);
    assert.equal(bal.totalEnd, 445.00);
  });

  it('preserves Reg + Extra === Total End invariant with mixed credits, bills, Interest, Other, and deficit transfer', () => {
    const budget = makeBaseBudget([
      { id: 'acc-bills', name: 'Bills', startingBalance: 300, extraStartingBalance: 50, startDate: '2026-12-01', enableExtraSavings: true }
    ]);
    budget.dailyMatrix = {
      'acc-bills_2026-12_3_interest_amount': 0.12,
      'acc-bills_2026-12_6_other_amount': -80.00, // forces deficit transfer from Reg -> Extra
      'acc-bills_2026-12_8_interest_amount': -5.00,
      'acc-bills_2026-12_10_other_amount': 12.34
    };

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-bills',
      targetDate: '2026-12-15',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    assert.equal(bal.totalEnd, round2(bal.regEnding + bal.extraEnding));
    // Total net: 300 + 50 - 44.99 + 0.12 - 80.00 - 5.00 + 12.34 = 232.47
    assert.equal(bal.totalEnd, 232.47);
    assert.equal(bal.extraEnding, 12.34);
    assert.equal(bal.regEnding, 220.13);
  });

  it('routes imported Interest credits and Interest charges into interest_amount instead of other_amount', () => {
    const budget = makeBaseBudget([
      { id: 'acc-mortgage', name: 'Mortgage', startingBalance: 1000, extraStartingBalance: 500, startDate: '2026-12-01', enableExtraSavings: true }
    ]);
    const res = processSpreadsheetImport({
      metadataState: budget,
      dailyMatrix: {},
      lineItems: [],
      transactions: [],
      data: {
        targetAccountId: 'acc-mortgage',
        transactions: [
          { date: '2026-12-10', description: 'INTEREST PAID', amount: 0.05, accountId: 'acc-mortgage' },
          { date: '2026-12-12', description: 'Loan Interest Charge', amount: -15.25, accountId: 'acc-mortgage' }
        ]
      },
      namespaces: { transactions: true },
      strategies: { transactions: 'merge' }
    });

    assert.equal(res.dailyMatrix['acc-mortgage_2026-12_10_interest_amount'], 0.05);
    assert.equal(res.dailyMatrix['acc-mortgage_2026-12_10_other_amount'], undefined);
    assert.equal(res.dailyMatrix['acc-mortgage_2026-12_12_interest_amount'], -15.25);
    assert.equal(res.dailyMatrix['acc-mortgage_2026-12_12_other_amount'], undefined);
  });

  it('formats debits, credits, zero, and -0 with zero -$0.00 artifacts', () => {
    assert.equal(fmtGrid(44.99, { isDebit: true }), '-$44.99');
    assert.equal(fmtGrid(-44.99, { isDebit: true }), '-$44.99');
    assert.equal(fmtGrid(44.99, { isDebit: false }), '$44.99');
    assert.equal(fmtGrid(0, { isDebit: true }), '$ -');
    assert.equal(fmtGrid(-0, { isDebit: true }), '$ -');
    assert.equal(fmtGrid(null, { isDebit: true }), '$ -');
    assert.equal(fmtGrid(undefined, { isDebit: false }), '$ -');

    // Dec 2026 Cell Phone Service zero total regression
    assert.equal(fmtDebit(0, { zeroText: '$0.00' }), '$0.00');
    assert.equal(fmtDebit(-0, { zeroText: '$0.00' }), '$0.00');
    assert.equal(fmtDebit(44.99, { zeroText: '$0.00' }), '-$44.99');

    assert.equal(fmtSignedMoney(0, { showPlus: true, zeroText: '$0.00' }), '$0.00');
    assert.equal(fmtSignedMoney(-0, { showPlus: true, zeroText: '$0.00' }), '$0.00');
    assert.equal(fmtSignedMoney(125.5, { showPlus: true }), '+$125.50');
    assert.equal(fmtSignedMoney(-125.5, { showPlus: true }), '-$125.50');
    assert.equal(fmtMoney(-0), '$0.00');
  });

  it('keeps bill editor sign round-trip positive without flipping sign', () => {
    const storedBillVal = 44.99;
    const display = fmtGrid(storedBillVal, { isDebit: true });
    assert.equal(display, '-$44.99');

    // Simulate InlineEdit.open() and commit()
    const draft = parseFloat(storedBillVal || 0).toFixed(2);
    assert.equal(draft, '44.99');
    const committed = round2(parseFloat(draft));
    assert.equal(committed, 44.99);
    assert.equal(fmtGrid(committed, { isDebit: true }), '-$44.99');
  });

  it('restores old backups without interest_amount or categories safely', () => {
    const legacyBudget = {
      accounts: [{ id: 'acc-legacy', name: 'Legacy', startingBalance: 400, extraStartingBalance: 100, startDate: '2026-12-01', enableExtraSavings: true }],
      people: [],
      bills: [],
      lineItems: [],
      transactions: []
    };
    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-legacy',
      targetDate: '2026-12-10',
      metadataState: legacyBudget,
      dailyMatrix: {},
      detailed: true
    });
    assert.equal(bal.regEnding, 400);
    assert.equal(bal.extraEnding, 100);
    assert.equal(bal.totalEnd, 500);
  });

  it('migrates pure "Interest" and "Interest Credit" cells from other_amount to interest_amount and routes to Reg', () => {
    const budget = {
      schemaVersion: 9,
      accounts: [
        { id: 'acc-savings', name: 'Savings', startingBalance: 500, extraStartingBalance: 200, startDate: '2026-12-01', enableExtraSavings: true }
      ],
      people: [],
      bills: [],
      lineItems: [],
      transactions: [],
      dailyMatrix: {
        'acc-savings_2026-12_5_other_amount': '$0.12',
        'acc-savings_2026-12_5_other_desc': '  Interest  ',
        'acc-savings_2026-12_10_other_amount': 1.25,
        'acc-savings_2026-12_10_other_desc': 'interest credit',
        'acc-savings_2026-12_12_interest_amount': 0.50,
        'acc-savings_2026-12_12_other_amount': 0.25,
        'acc-savings_2026-12_12_other_desc': 'INTEREST CREDIT',
        'acc-savings_2026-12_15_other_amount': 0,
        'acc-savings_2026-12_15_other_desc': 'Interest'
      }
    };

    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(budget);
    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
    assert.equal(details.v10.migratedInterestCount, 4);

    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_5_interest_amount'], 0.12);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_5_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_5_other_desc'], undefined);

    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_10_interest_amount'], 1.25);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_10_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_10_other_desc'], undefined);

    // Combines cleanly via round2 when interest_amount already exists
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_12_interest_amount'], 0.75);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_12_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_12_other_desc'], undefined);

    // Zero pure interest cleans stale keys without writing a redundant 0 entry
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_15_interest_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_15_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_15_other_desc'], undefined);

    const balBefore = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-savings',
      targetDate: '2026-12-20',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });
    const balAfter = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-savings',
      targetDate: '2026-12-20',
      metadataState: migrated,
      dailyMatrix: migrated.dailyMatrix,
      detailed: true
    });
    assert.equal(balAfter.totalEnd, balBefore.totalEnd);
    assert.equal(balAfter.regEnding, 502.12);
    assert.equal(balAfter.extraEnding, 200.00);
    assert.equal(balAfter.totalEnd, 702.12);
  });

  it('migrates "Interest Earned" cells on a V10 -> V11 upgrade, routes to Reg, and stays idempotent', () => {
    const budget = {
      schemaVersion: 10,
      accounts: [
        { id: 'acc-savings', name: 'Savings', startingBalance: 500, extraStartingBalance: 200, startDate: '2026-12-01', enableExtraSavings: true }
      ],
      people: [],
      bills: [],
      lineItems: [],
      transactions: [],
      dailyMatrix: {
        'acc-savings_2026-12_21_other_amount': '$0.87',
        'acc-savings_2026-12_21_other_desc': '  Interest Earned  ',
        'acc-savings_2026-12_22_other_amount': 1.13,
        'acc-savings_2026-12_22_other_desc': 'INTEREST EARNED'
      }
    };

    const balBefore = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-savings',
      targetDate: '2026-12-31',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(budget);
    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
    assert.equal(details.v11.migratedInterestCount, 2);

    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_21_interest_amount'], 0.87);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_21_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_21_other_desc'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_22_interest_amount'], 1.13);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_22_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-savings_2026-12_22_other_desc'], undefined);

    const balAfter = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-savings',
      targetDate: '2026-12-31',
      metadataState: migrated,
      dailyMatrix: migrated.dailyMatrix,
      detailed: true
    });
    // Interest routes to Reg, so Reg carries the full $2.00 and Extra stays $200.00
    assert.equal(balAfter.regEnding, 502.00);
    assert.equal(balAfter.extraEnding, 200.00);
    // Total End is preserved to the cent across the migration
    assert.equal(balAfter.totalEnd, 702.00);
    assert.equal(balAfter.totalEnd, balBefore.totalEnd);

    // Second run is a no-op and leaves the matrix untouched
    const secondRun = runBudgetMigrations(migrated);
    assert.equal(secondRun.wasMigrated, false);
    assert.deepEqual(secondRun.budget.dailyMatrix, migrated.dailyMatrix);

    // Strict full-string match: merged or extended descriptions never migrate
    const nonPure = {
      dailyMatrix: {
        'acc-savings_2026-12_23_other_amount': 4.00,
        'acc-savings_2026-12_23_other_desc': 'Interest Earned | Bonus',
        'acc-savings_2026-12_24_other_amount': 5.00,
        'acc-savings_2026-12_24_other_desc': 'Interest Earned Bonus'
      }
    };
    const nonPureResult = migratePureInterestEntries(nonPure);
    assert.equal(nonPureResult.modifiedCount, 0);
    assert.deepEqual(nonPureResult.budget.dailyMatrix, nonPure.dailyMatrix);
  });

  it('skips merged or unrelated other_desc entries safely without double counting or data loss', () => {
    const budget = {
      schemaVersion: 9,
      accounts: [{ id: 'acc-1', name: 'Checking', startingBalance: 500, extraStartingBalance: 100, startDate: '2026-12-01', enableExtraSavings: true }],
      people: [],
      bills: [],
      lineItems: [],
      transactions: [],
      dailyMatrix: {
        'acc-1_2026-12_10_other_amount': -2.99,
        'acc-1_2026-12_10_other_desc': 'Interest Credit | ATM Fee',
        'acc-1_2026-12_12_other_amount': -12.50,
        'acc-1_2026-12_12_other_desc': 'Loan Interest Paid',
        'acc-1_2026-12_14_other_amount': 'not-a-number',
        'acc-1_2026-12_14_other_desc': 'Interest',
        'acc-1_2026-12_16_other_desc': 'Interest Credit'
      }
    };

    const { budget: migrated, modifiedCount } = migratePureInterestEntries(budget);
    assert.equal(modifiedCount, 0);
    assert.deepEqual(migrated.dailyMatrix, budget.dailyMatrix);
  });

  it('is idempotent when Interest migration runs twice and handles legacy string amounts', () => {
    const legacyBackup = {
      accounts: [{ id: 'acc-1', name: 'Checking', startingBalance: 100, extraStartingBalance: 50, startDate: '2026-12-01', enableExtraSavings: true }],
      dailyMatrix: {
        'acc-1_2026-12_10_other_amount': '($0.50)',
        'acc-1_2026-12_10_other_desc': 'Interest',
        'acc-1_2026-12_11_interest_amount': '$1.00',
        'acc-1_2026-12_11_other_amount': '$0.25',
        'acc-1_2026-12_11_other_desc': 'Interest Credit'
      }
    };

    const first = migratePureInterestEntries(legacyBackup);
    assert.equal(first.modifiedCount, 2);
    assert.equal(first.budget.dailyMatrix['acc-1_2026-12_10_interest_amount'], -0.5);
    assert.equal(first.budget.dailyMatrix['acc-1_2026-12_11_interest_amount'], 1.25);

    const second = migratePureInterestEntries(first.budget);
    assert.equal(second.modifiedCount, 0);
    assert.deepEqual(second.budget.dailyMatrix, first.budget.dailyMatrix);

    const mig1 = runBudgetMigrations({ ...legacyBackup, schemaVersion: 9 });
    const mig2 = runBudgetMigrations(mig1.budget);
    assert.equal(mig2.wasMigrated, false);
    assert.deepEqual(mig2.budget.dailyMatrix, mig1.budget.dailyMatrix);
  });

  it('formats Dashboard/Header Net Flow with "$" for positive, negative, zero, and -0', () => {
    assert.equal(fmtSignedMoney(362.18, { showPlus: true, zeroText: '$0.00' }), '+$362.18');
    assert.equal(fmtSignedMoney(-362.18, { showPlus: true, zeroText: '$0.00' }), '-$362.18');
    assert.equal(fmtSignedMoney(0, { showPlus: true, zeroText: '$0.00' }), '$0.00');
    assert.equal(fmtSignedMoney(-0, { showPlus: true, zeroText: '$0.00' }), '$0.00');
  });

  it('keeps Extra-to-Reg deficit spillover flooring Extra at $0.00 intact', () => {
    const budget = makeBaseBudget([
      { id: 'acc-bills', name: 'Bills', startingBalance: 300, extraStartingBalance: 40, startDate: '2026-12-01', enableExtraSavings: true }
    ]);
    budget.dailyMatrix['acc-bills_2026-12_10_other_amount'] = -100.00;

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-bills',
      targetDate: '2026-12-10',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    // Reg: 300 - 44.99 (bill) - 60.00 (spillover from Extra deficit) = 195.01; Extra floors at 0.00
    assert.equal(bal.extraEnding, 0);
    assert.equal(bal.regEnding, 195.01);
    assert.equal(bal.totalEnd, 195.01);
  });

  it('migrates pure "Interest Paid" cells in V13 while keeping extended strings rejected and remaining idempotent', () => {
    assert.equal(isPureInterestDescription('Interest Paid'), true);
    assert.equal(isPureInterestDescription('  INTEREST PAID  '), true);
    assert.equal(isPureInterestDescription('Loan Interest Paid'), false);
    assert.equal(isPureInterestDescription('Interest Paid | Fee'), false);
    assert.equal(isPureInterestDescription('Interest Earned Bonus'), false);

    const budget = {
      schemaVersion: 12,
      accounts: [
        {
          id: 'acc-hoa',
          name: 'HOA Savings',
          startingBalance: 1000,
          extraStartingBalance: 200,
          startDate: '2026-11-01',
          enableExtraSavings: true,
          interestSettings: {
            enabled: true,
            apyPercent: 0.01,
            scheduleType: 'last_business_day',
            nominalDay: 'last',
            businessDayAdjustment: 'prior',
            balanceBasis: 'ledger_total_end',
            roundingMode: 'half_up',
            actualMatchWindowDays: 10
          }
        }
      ],
      people: [],
      bills: [],
      lineItems: [],
      transactions: [],
      dailyMatrix: {
        'acc-hoa_2026-11_30_other_amount': 0.02,
        'acc-hoa_2026-11_30_other_desc': '  Interest Paid  ',
        'acc-hoa_2026-11_15_other_amount': -5.00,
        'acc-hoa_2026-11_15_other_desc': 'Interest Paid | Fee'
      }
    };

    // Pre-migration baseline with auto-estimation off so the V13 engine does not add a phantom
    // estimated credit on the Nov 30 credit date (no interest_amount cell exists before migration).
    const budgetNoEstimate = {
      ...budget,
      accounts: budget.accounts.map(a => ({ ...a, interestSettings: { ...a.interestSettings, enabled: false } }))
    };
    const balBefore = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-hoa',
      targetDate: '2026-12-01',
      metadataState: budgetNoEstimate,
      dailyMatrix: budget.dailyMatrix,
      detailed: true
    });

    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(budget);
    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, 13);
    assert.equal(details.v13.migratedInterestCount, 1);
    assert.equal(details.v13.accountsUpdatedCount, 1);

    assert.equal(migrated.dailyMatrix['acc-hoa_2026-11_30_interest_amount'], 0.02);
    assert.equal(migrated.dailyMatrix['acc-hoa_2026-11_30_other_amount'], undefined);
    assert.equal(migrated.dailyMatrix['acc-hoa_2026-11_30_other_desc'], undefined);
    // Merged description untouched
    assert.equal(migrated.dailyMatrix['acc-hoa_2026-11_15_other_amount'], -5.00);
    assert.equal(migrated.dailyMatrix['acc-hoa_2026-11_15_other_desc'], 'Interest Paid | Fee');
    // Untouched V12 default upgraded to preceding_friday + apy_daily_compound + actual_or_scheduled
    assert.equal(migrated.accounts[0].interestSettings.businessDayAdjustment, 'preceding_friday');
    assert.equal(migrated.accounts[0].interestSettings.rateBasis, 'apy_daily_compound');
    assert.equal(migrated.accounts[0].interestSettings.accrualResetMode, 'actual_or_scheduled');

    const balAfter = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-hoa',
      targetDate: '2026-12-01',
      metadataState: migrated,
      dailyMatrix: migrated.dailyMatrix,
      detailed: true
    });
    assert.equal(balAfter.totalEnd, balBefore.totalEnd);
    assert.equal(balAfter.regEnding, 1000.02);
    assert.equal(balAfter.extraEnding, 195.00);

    // Strictly idempotent
    const secondRun = runBudgetMigrations(migrated);
    assert.equal(secondRun.wasMigrated, false);
    assert.deepEqual(secondRun.budget.dailyMatrix, migrated.dailyMatrix);
  });
});
