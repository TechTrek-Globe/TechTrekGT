import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';

import {
  computeEffectiveLockBoundary,
  calculateRunningBalanceAsOf,
  allocateEarnerCredit
} from '../src/utils/ledgerEngine.js';
import {
  runBudgetMigrations,
  purgeStaleProjectedStatementRows,
  CURRENT_BUDGET_SCHEMA_VERSION
} from '../src/migrations/budgetMigrations.js';
import { isAllowedSchemaMigrationShrink } from '../src/worker.js';
import { detectFileType } from '../src/utils/importer.js';
import { parseSingleSheet, parseSpreadsheet } from '../src/utils/spreadsheetParser.js';
import { processSpreadsheetImport } from '../src/utils/spreadsheet.js';
import { round2 } from '../src/utils/formatters.js';

function buildDenseDailyRows(startIso, endIso, balance = 1000) {
  const rows = {};
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  const cur = new Date(sy, sm - 1, sd);
  const end = new Date(ey, em - 1, ed);
  while (cur <= end) {
    const iso = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
    rows[iso] = { regEnding: balance, extraEnding: 0, totalEnding: balance };
    cur.setDate(cur.getDate() + 1);
  }
  return rows;
}

describe('Mortgage account monthly ledger population & stale importedLedgerRows fix', () => {
  const TODAY = '2026-12-14';

  it('keeps past dates (< todayStr) locked to prevent duplicates while projecting todayStr and forward cleanly', () => {
    const mortgageAcc = {
      id: 'acc-mortgage',
      name: 'Mortgage',
      type: 'checking',
      startingBalance: 2500,
      extraStartingBalance: 0,
      enableExtraSavings: false,
      startDate: '2026-09-01',
      ledgerMode: 'import',
      enabledEarners: ['p-alice'],
      importedLedgerRows: buildDenseDailyRows('2026-09-01', '2027-06-06', 2500)
    };

    const people = [
      {
        id: 'p-alice',
        name: 'Alice',
        payFrequency: 'semi-monthly',
        payDay1: 1,
        payDay2: 15,
        accountAllocations: { 'acc-mortgage': 1100 }
      }
    ];
    const bills = [
      {
        id: 'bill-mortgage',
        name: 'Mortgage Payment',
        amount: 2200,
        dueDay: 1,
        period: 'Monthly',
        accountId: 'acc-mortgage',
        splits: { 'p-alice': 100 }
      }
    ];
    const fundingGoals = [];
    const transactions = [
      { id: 'txn-1', accountId: 'acc-mortgage', date: '2026-09-30', amount: -2200, description: 'Mortgage Payment' }
    ];
    // Simulate a past bill paid on Dec 3 (shifted from dueDay 1) with no 0 override on Dec 1
    const dailyMatrix = {
      'acc-mortgage_2026-12_3_bill_bill-mortgage': 2200
    };

    const boundary = computeEffectiveLockBoundary({
      account: mortgageAcc,
      transactions,
      dailyMatrix,
      todayStr: TODAY
    });

    assert.equal(boundary.hasFutureImportRows, true);
    assert.equal(boundary.effectiveLockEnd, '2026-12-13', 'All past dates (< todayStr) stay locked');

    // Past date Dec 1 (< todayStr 2026-12-14) MUST stay locked: zero duplicate scheduled bill or projected credit
    const nov30 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-11-30',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    const dec01 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-01',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(dec01.regEnding - nov30.regEnding), 0, 'Past Dec 1 must remain locked with zero duplicate bill or credit');

    // Dec 3 recorded actual bill still applies (-2200)
    const dec03 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-03',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(dec03.regEnding - dec01.regEnding), -2200, 'Recorded actual Dec 3 bill still applies');

    // Forward date Dec 15 (>= todayStr) unlocks and projects Alice credit (+1100)
    const dec14 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-14',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    const dec15 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-15',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(dec15.regEnding - dec14.regEnding), 1100, 'Dec 15 (>= todayStr) must project +1100 earner credit');

    // Forward date Jan 1, 2027 projects both +1100 credit and -2200 Mortgage bill (net -1100)
    const dec31 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-31',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    const jan01 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2027-01-01',
      metadataState: { accounts: [mortgageAcc], people, bills, fundingGoals },
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(jan01.regEnding - dec31.regEnding), -1100, 'Jan 1 forward projects +1100 credit and -2200 Mortgage bill');
  });

  it('locks through yesterdayStr on imported accounts even when transactions stopped months ago (prevents past duplicates)', () => {
    const mortgageAcc = {
      id: 'acc-mortgage-tail',
      name: 'Mortgage',
      startDate: '2026-09-01',
      ledgerMode: 'import',
      importedLedgerRows: {
        '2026-09-30': { regEnding: 2500, extraEnding: 0, totalEnding: 2500 }
      }
    };
    const transactions = [
      { id: 't1', accountId: 'acc-mortgage-tail', date: '2026-09-30', amount: -2200, description: 'Mortgage' }
    ];

    const boundary = computeEffectiveLockBoundary({
      account: mortgageAcc,
      transactions,
      dailyMatrix: {},
      todayStr: TODAY
    });

    assert.equal(boundary.isImportMode, true);
    assert.equal(boundary.effectiveLockEnd, '2026-12-13');

    // If a real bank transaction posted ON todayStr, todayStr stays locked and tomorrow onward projects
    const boundaryTodayTxn = computeEffectiveLockBoundary({
      account: mortgageAcc,
      transactions: [...transactions, { id: 't2', accountId: 'acc-mortgage-tail', date: TODAY, amount: -50, description: 'Fee' }],
      dailyMatrix: {},
      todayStr: TODAY
    });
    assert.equal(boundaryTodayTxn.effectiveLockEnd, TODAY);
  });

  it('Migration V9 purges only future rows (>= todayStr) while preserving all past rows (< todayStr) and clean accounts', () => {
    const budget = {
      schemaVersion: 8,
      accounts: [
        {
          id: 'acc-mortgage',
          name: 'Mortgage',
          startDate: '2026-09-01',
          ledgerMode: 'import',
          importedLedgerRows: buildDenseDailyRows('2026-09-01', '2027-02-01', 2500)
        },
        {
          id: 'acc-checking',
          name: 'Bills Checking',
          startDate: '2026-09-01',
          ledgerMode: 'import',
          importedLedgerRows: {
            '2026-09-01': { regEnding: 3000, extraEnding: 0, totalEnding: 3000 },
            '2026-10-15': { regEnding: 3200, extraEnding: 0, totalEnding: 3200 },
            '2026-12-10': { regEnding: 3450, extraEnding: 0, totalEnding: 3450 }
          }
        }
      ],
      people: [],
      bills: [],
      dailyMatrix: {},
      transactions: [
        { id: 't-m1', accountId: 'acc-mortgage', date: '2026-09-30', amount: -2200, description: 'Mortgage' },
        { id: 't-c1', accountId: 'acc-checking', date: '2026-12-10', amount: -150, description: 'Power' }
      ]
    };

    const { budget: migrated, wasMigrated, details } = runBudgetMigrations(budget, { todayStr: TODAY });
    assert.equal(wasMigrated, true);
    assert.equal(migrated.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
    assert.equal(details.v9.staleAccountsPurged, 1);
    assert.ok(details.v9.removedRowCount >= 50);

    const mortgage = migrated.accounts.find(a => a.id === 'acc-mortgage');
    const checking = migrated.accounts.find(a => a.id === 'acc-checking');

    // Mortgage preserves ALL past rows (< todayStr) and purges todayStr + future stale workbook rows
    assert.ok(mortgage.importedLedgerRows['2026-09-30']);
    assert.ok(mortgage.importedLedgerRows['2026-12-01'], 'Past Dec 1 row must be preserved');
    assert.ok(mortgage.importedLedgerRows['2026-12-13'], 'Yesterday row must be preserved');
    assert.equal(mortgage.importedLedgerRows['2026-12-14'], undefined, 'Stale todayStr workbook row purged so today projects');
    assert.equal(mortgage.importedLedgerRows['2027-01-15'], undefined, 'Stale future row purged');
    assert.equal(mortgage.ledgerMode, 'import', 'ledgerMode must remain import');

    // Working Checking account keeps all genuine historical rows untouched
    assert.deepEqual(Object.keys(checking.importedLedgerRows).sort(), ['2026-09-01', '2026-10-15', '2026-12-10']);

    // Idempotent on second run
    const secondRun = runBudgetMigrations(migrated, { todayStr: TODAY });
    assert.equal(secondRun.wasMigrated, false);
    assert.equal(secondRun.budget.schemaVersion, CURRENT_BUDGET_SCHEMA_VERSION);
  });

  it('Migration V9 never erases past rows or flips ledgerMode even when account has zero flat transactions', () => {
    const budget = {
      schemaVersion: 8,
      accounts: [
        {
          id: 'acc-mortgage-matrix',
          name: 'Mortgage',
          startDate: '2026-09-01',
          ledgerMode: 'import',
          importedLedgerRows: buildDenseDailyRows('2026-09-01', '2027-01-31', 1500)
        }
      ],
      dailyMatrix: {
        'acc-mortgage-matrix_2026-10_1_bill_b1': 2200
      },
      transactions: []
    };

    const { budget: purged, modifiedCount } = purgeStaleProjectedStatementRows(budget, { todayStr: TODAY });
    assert.equal(modifiedCount, 1);
    const acc = purged.accounts[0];
    assert.ok(acc.importedLedgerRows['2026-10-01']);
    assert.ok(acc.importedLedgerRows['2026-12-13']);
    assert.equal(acc.importedLedgerRows['2026-12-14'], undefined);
    assert.equal(acc.importedLedgerRows['2027-01-15'], undefined);
    assert.equal(acc.ledgerMode, 'import');
  });

  it('CAS shrink guard allows legitimate forward schema upgrade with preserved entities and blocks real data-loss wipes', () => {
    const storedV8 = {
      schemaVersion: 8,
      accounts: [{ id: 'a1' }, { id: 'a2' }],
      bills: [{ id: 'b1' }, { id: 'b2' }],
      people: [{ id: 'p1' }],
      transactions: [{ id: 't1' }]
    };

    const validV9 = {
      ...storedV8,
      schemaVersion: 9
    };
    assert.equal(isAllowedSchemaMigrationShrink(storedV8, validV9), true);

    // Same schema version shrink must still be rejected
    assert.equal(isAllowedSchemaMigrationShrink(storedV8, { ...storedV8 }), false);

    // Forward schema version that wiped accounts or bills must still be rejected
    assert.equal(isAllowedSchemaMigrationShrink(storedV8, {
      schemaVersion: 9,
      accounts: [],
      bills: [],
      people: [],
      transactions: []
    }), false);
  });

  it('treats enabledEarners: [] consistently as uninitialized / all earners in ledgerEngine', () => {
    const mortgageAcc = {
      id: 'acc-mortgage',
      name: 'Mortgage',
      startingBalance: 0,
      enableExtraSavings: false,
      startDate: '2026-12-01',
      enabledEarners: []
    };
    const people = [
      {
        id: 'p-alice',
        name: 'Alice',
        payFrequency: 'semi-monthly',
        payDay1: 1,
        payDay2: 15,
        accountAllocations: { 'acc-mortgage': 1000 }
      }
    ];
    const fundingGoals = [];

    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-01',
      metadataState: { accounts: [mortgageAcc], people, bills: [], fundingGoals },
      dailyMatrix: {},
      transactions: [],
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(bal.regEnding, 1000);

    const allAlloc = allocateEarnerCredit(
      people[0],
      'all',
      2026,
      11,
      1,
      { accounts: [mortgageAcc], people, bills: [], fundingGoals },
      {},
      { isLockedDay: false }
    );
    assert.equal(allAlloc.earnerDeposit, 1000);
  });

  it('recognizes Mortgage sheets and scopes bill matching to targetAccountId first without cross-account misrouting', async () => {
    assert.equal(detectFileType('household.xlsx', ['Mortgage']), 'emory_parc');

    const wb = XLSX.utils.book_new();
    const wsDash = XLSX.utils.aoa_to_sheet([['Summary'], ['Total', 1000]]);
    const ws = XLSX.utils.aoa_to_sheet([
      ['Date', 'Regular Beg Balance', 'Mortgage Payment', 'Regular Ending Balance'],
      ['2026-10-01', 3000, 2200, 800]
    ]);
    XLSX.utils.book_append_sheet(wb, wsDash, 'Dashboard');
    XLSX.utils.book_append_sheet(wb, ws, 'Mortgage');
    const xlsxBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const parsedWorkbook = parseSpreadsheet(xlsxBuf, 'household.xlsx');
    assert.equal(parsedWorkbook.success, true);
    assert.ok(parsedWorkbook.budget.accounts.some(a => a.name.toLowerCase().includes('mortgage')));
    assert.ok(parsedWorkbook.budget.transactions.some(t => Math.abs(t.amount) === 2200));

    // Account-scoped matching in parseSingleSheet: prefer Mortgage bill over another account's bill with overlapping name
    const existingBills = [
      { id: 'bill-other-acc', name: 'Escrow Mortgage Fee', accountId: 'acc-bills', amount: 100 },
      { id: 'bill-mortgage-acc', name: 'Mortgage', accountId: 'acc-mortgage', amount: 2200 }
    ];
    const parsedSheet = parseSingleSheet({
      rawRows: [
        ['Date', 'Description', 'Amount'],
        ['2026-10-01', 'MORTGAGE ACH DEBIT', '-2200.00']
      ],
      sheetName: 'Mortgage',
      headerRowIdx: 0,
      targetAccountId: 'acc-mortgage',
      targetAccountName: 'Mortgage',
      existingBills,
      existingPeople: [],
      existingAccounts: [
        { id: 'acc-bills', name: 'Bills' },
        { id: 'acc-mortgage', name: 'Mortgage' }
      ]
    });
    assert.equal(parsedSheet.transactions.length, 1);
    assert.equal(parsedSheet.transactions[0].billId, 'bill-mortgage-acc');

    // Single-account import with debit matching ONLY another account's bill must not misroute into the other account's dailyMatrix
    const res = processSpreadsheetImport({
      namespaces: { transactions: true },
      strategies: { transactions: 'merge' },
      data: {
        targetAccountId: 'acc-mortgage',
        transactions: [
          { id: 't-cross', date: '2026-10-05', description: 'Escrow Mortgage Fee', amount: -100, accountId: 'acc-mortgage' }
        ]
      },
      metadataState: {
        accounts: [
          { id: 'acc-bills', name: 'Bills', startingBalance: 500, startDate: '2026-10-01' },
          { id: 'acc-mortgage', name: 'Mortgage', startingBalance: 2500, startDate: '2026-10-01' }
        ],
        people: [],
        bills: [
          { id: 'bill-other-acc', name: 'Escrow Mortgage Fee', accountId: 'acc-bills', amount: 100, dueDay: 5 }
        ],
        fundingGoals: []
      },
      dailyMatrix: {},
      transactions: []
    });

    assert.equal(res.success, true);
    assert.equal(res.dailyMatrix['acc-bills_2026-10_5_bill_bill-other-acc'], undefined, 'Must not pollute acc-bills dailyMatrix');
    assert.equal(res.dailyMatrix['acc-mortgage_2026-10_5_other_amount'], -100, 'Must keep debit on acc-mortgage as Other');
    assert.ok(res.importWarnings.some(w => w.kind === 'cross_account'), 'Must still surface cross_account warning');
  });
});
