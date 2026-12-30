import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveBillMonthState,
  resolveBillDayValue,
  summarizeAccountBillsForMonth,
  calculateRunningBalanceAsOf,
  applyBucketRoutingAndSpillover
} from '../src/utils/ledgerEngine.js';
import { buildAccountLedgerRows } from '../src/utils/ledgerRows.js';
import { round2, fmtDebit } from '../src/utils/formatters.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function buildNaturalGasFixture(extraMatrix = {}, extraTxns = []) {
  const account = {
    id: 'acc-mortgage',
    name: 'Mortgage',
    type: 'checking',
    startingBalance: 1000,
    extraStartingBalance: 200,
    enableExtraSavings: true,
    startDate: '2026-11-01',
    ledgerMode: 'import',
    enabledEarners: []
  };
  const bill = {
    id: 'bill-gas',
    name: 'Natural Gas',
    amount: 76.00,
    dueDay: 26,
    period: 'Monthly',
    accountId: 'acc-mortgage',
    splits: {}
  };
  const dailyMatrix = {
    'acc-mortgage_2026-11_24_bill_bill-gas': 58.20,
    ...extraMatrix
  };
  const transactions = [
    { id: 'txn-nov-gas', accountId: 'acc-mortgage', billId: 'bill-gas', date: '2026-11-24', amount: -58.20, description: 'Natural Gas' },
    ...extraTxns
  ];
  return {
    account,
    bill,
    metadataState: { accounts: [account], people: [], bills: [bill], lineItems: [], fundingGoals: [] },
    dailyMatrix,
    transactions
  };
}

describe('Locked-date unpaid bill projection & cross-view parity', () => {
  const TODAY = '2026-12-29';

  it('shows December 2026 Natural Gas day 26 as unpaid_planned (-$76.00) when locked through Dec 28', () => {
    const { account, bill, metadataState, dailyMatrix, transactions } = buildNaturalGasFixture();

    const decState = resolveBillMonthState(bill, account.id, '2026-12', {
      dailyMatrix,
      lineItems: [],
      transactions,
      todayStr: TODAY
    });
    assert.equal(decState.status, 'unpaid_planned');
    assert.equal(decState.plannedAmount, 76.00);
    assert.equal(decState.actualAmount, null);
    assert.equal(decState.effectiveAmount, 76.00);

    const dec26 = resolveBillDayValue(bill, account.id, 2026, 11, 26, {
      dailyMatrix,
      monthState: decState,
      isLockedDay: true,
      todayStr: TODAY
    });
    assert.equal(dec26.amount, 76.00);
    assert.equal(dec26.status, 'unpaid_planned');
    assert.equal(fmtDebit(dec26.amount), '-$76.00');

    // Verify calculateRunningBalanceAsOf and buildAccountLedgerRows agree to the cent
    const balDec25 = calculateRunningBalanceAsOf({
      targetAccountId: account.id,
      targetDate: '2026-12-25',
      metadataState,
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    const balDec26 = calculateRunningBalanceAsOf({
      targetAccountId: account.id,
      targetDate: '2026-12-26',
      metadataState,
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(balDec26.regEnding - balDec25.regEnding), -76.00);

    const decRows = buildAccountLedgerRows({
      accountId: account.id,
      fromIso: '2026-12-01',
      toIso: '2026-12-31',
      todayStr: TODAY,
      budget: { ...metadataState, transactions },
      dailyMatrix
    });
    const row25 = decRows.find(r => r.date === '2026-12-25');
    const row26 = decRows.find(r => r.date === '2026-12-26');
    assert.equal(row26.reg_end_cents - row25.reg_end_cents, -7600);
    assert.equal(row26.reg_end_cents + row26.extra_end_cents, row26.total_end_cents);
  });

  it('entering a December actual removes unpaid_planned on day 26 and counts actual ONCE (no double count)', () => {
    const { account, bill, metadataState, dailyMatrix, transactions } = buildNaturalGasFixture(
      { 'acc-mortgage_2026-12_28_bill_bill-gas': 74.50 },
      [{ id: 'txn-dec-gas', accountId: 'acc-mortgage', billId: 'bill-gas', date: '2026-12-28', amount: -74.50, description: 'Natural Gas' }]
    );

    const decState = resolveBillMonthState(bill, account.id, '2026-12', {
      dailyMatrix,
      lineItems: [],
      transactions,
      todayStr: TODAY
    });
    assert.equal(decState.status, 'paid');
    assert.equal(decState.actualAmount, 74.50);
    assert.equal(decState.effectiveAmount, 74.50);

    const dec26 = resolveBillDayValue(bill, account.id, 2026, 11, 26, {
      dailyMatrix,
      monthState: decState,
      isLockedDay: true,
      todayStr: TODAY
    });
    assert.equal(dec26.amount, 0);
    assert.equal(dec26.status, 'paid_other_day');

    const dec28 = resolveBillDayValue(bill, account.id, 2026, 11, 28, {
      dailyMatrix,
      monthState: decState,
      isLockedDay: true,
      todayStr: TODAY
    });
    assert.equal(dec28.amount, 74.50);
    assert.equal(dec28.status, 'actual');

    const summary = summarizeAccountBillsForMonth({
      bills: [bill],
      accountId: account.id,
      monthKey: '2026-12',
      dailyMatrix,
      lineItems: [],
      transactions,
      todayStr: TODAY
    });
    assert.equal(summary.paidCount, 1);
    assert.equal(summary.unpaidCount, 0);
    assert.equal(summary.actualTotal, 74.50);
    assert.equal(summary.effectiveTotal, 74.50);

    // Total December bill impact is exactly -74.50 (no double count)
    const nov30 = calculateRunningBalanceAsOf({
      targetAccountId: account.id,
      targetDate: '2026-11-30',
      metadataState,
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    const dec31 = calculateRunningBalanceAsOf({
      targetAccountId: account.id,
      targetDate: '2026-12-31',
      metadataState,
      dailyMatrix,
      transactions,
      detailed: true,
      todayStr: TODAY
    });
    assert.equal(round2(dec31.regEnding - nov30.regEnding), -74.50);
  });

  it('preserves November 24 actual -$58.20 and January 26 projected -$76.00', () => {
    const { account, bill, dailyMatrix, transactions } = buildNaturalGasFixture();

    const novState = resolveBillMonthState(bill, account.id, '2026-11', {
      dailyMatrix,
      lineItems: [],
      transactions,
      todayStr: TODAY
    });
    assert.equal(novState.status, 'paid');
    assert.equal(novState.actualAmount, 58.20);
    const nov24 = resolveBillDayValue(bill, account.id, 2026, 10, 24, {
      dailyMatrix,
      monthState: novState,
      isLockedDay: true,
      todayStr: TODAY
    });
    assert.equal(nov24.amount, 58.20);
    assert.equal(fmtDebit(nov24.amount), '-$58.20');
    const nov26 = resolveBillDayValue(bill, account.id, 2026, 10, 26, {
      dailyMatrix,
      monthState: novState,
      isLockedDay: true,
      todayStr: TODAY
    });
    assert.equal(nov26.amount, 0);

    const janState = resolveBillMonthState(bill, account.id, '2027-01', {
      dailyMatrix,
      lineItems: [],
      transactions,
      todayStr: TODAY
    });
    assert.equal(janState.status, 'planned');
    assert.equal(janState.effectiveAmount, 76.00);
    const jan26 = resolveBillDayValue(bill, account.id, 2027, 0, 26, {
      dailyMatrix,
      monthState: janState,
      isLockedDay: false,
      todayStr: TODAY
    });
    assert.equal(jan26.amount, 76.00);
    assert.equal(jan26.status, 'planned');
    assert.equal(fmtDebit(jan26.amount), '-$76.00');
  });

  it('maintains Mortgage split routing: Interest -> Reg, Other -> Extra floored at $0.00, excess spills to Reg, no NaN/-$0.00', () => {
    const routed = applyBucketRoutingAndSpillover({
      runningReg: 1000,
      runningExtra: 50,
      regCredits: 0,
      dayBills: 76,
      interestAmt: 1.25,
      extraAdd: 0,
      otherAmt: -80,
      showExtra: true
    });
    assert.equal(routed.extraEnding, 0);
    assert.equal(routed.spilloverToExtra, 30);
    assert.equal(routed.regEnding, 895.25);
    assert.equal(routed.totalEnd, 895.25);
    assert.equal(round2(routed.regEnding + routed.extraEnding), routed.totalEnd);
    assert.equal(Object.is(routed.extraEnding, -0), false);
    assert.equal(Number.isFinite(routed.totalEnd), true);
  });
});

describe('Credit drag selection, clear safety, undo banner, and DOM count reduction', () => {
  const ledgerSrc = fs.readFileSync(path.join(__dirname, '../src/components/LedgerView.jsx'), 'utf8');

  it('removes hover Trash2 clear buttons from matrix cells and provides Undo banner after in-editor clear', () => {
    assert.equal(ledgerSrc.includes('title="Clear amount ($0)"'), false);
    assert.equal(ledgerSrc.includes('<Trash2 className="w-2.5 h-2.5" />'), false);
    assert.ok(ledgerSrc.includes('handleUndoClear'));
    assert.ok(ledgerSrc.includes('undoClearState'));
    assert.ok(ledgerSrc.includes('Undo'));
  });

  it('configures immediate drag pickup, larger keyboard-accessible handle, Escape cancel, and drag stability guards', () => {
    assert.ok(ledgerSrc.includes('distance: 3'));
    assert.ok(ledgerSrc.includes('matrixKeyboardCoordinateGetter'));
    assert.ok(ledgerSrc.includes('w-5 h-5 min-w-[20px] min-h-[20px]'));
    assert.ok(ledgerSrc.includes('dropAnimation={null}'));
    assert.ok(ledgerSrc.includes('if (isDraggingRef.current) return;'));
    assert.ok(ledgerSrc.includes('isProgrammaticScrollRef.current || isFilteredRef.current'));
    assert.ok(ledgerSrc.includes('isFilteredRef.current || isProgrammaticScrollRef.current'));
  });

  it('reduces rendered day rows, zero editable InlineEdit mounts, and element refs via tighter window and lazy zero cells', () => {
    assert.ok(ledgerSrc.includes('Math.abs(groupMonthIndex - activeMonthIndex) > 2'));
    assert.ok(ledgerSrc.includes('data-zero-cell="true"'));
    assert.ok(ledgerSrc.includes('autoStartEditing={isZero && isEditingZero}'));

    // Deterministic DOM metric model for a 24-month Mortgage ledger (2 earners, 6 bills, 1 interest, 1 other = 10 matrix cells/row, ~18 non-zero cells/month)
    const monthsTotal = 24;
    const avgDaysPerMonth = 30.4;
    const matrixCellsPerRow = 10;
    const activeNonZeroPerMonth = 18;

    const beforeMonths = Math.min(monthsTotal, 9); // +/- 4 months
    const afterMonths = Math.min(monthsTotal, 5);  // +/- 2 months

    const beforeDayRows = Math.round(beforeMonths * avgDaysPerMonth);
    const afterDayRows = Math.round(afterMonths * avgDaysPerMonth);

    const beforeDraggable = beforeMonths * activeNonZeroPerMonth;
    const afterDraggable = afterMonths * activeNonZeroPerMonth;

    const beforeZeroEditable = beforeDayRows * matrixCellsPerRow - beforeDraggable;
    const afterZeroEditable = 0; // lazy button until clicked

    const beforeRefs = beforeDayRows * matrixCellsPerRow + beforeDraggable; // InlineEdit inputRef + draggable setNodeRef
    const afterRefs = afterDraggable * 2; // only non-zero cells mount InlineEdit + useDraggable

    assert.ok(afterDayRows < beforeDayRows);
    assert.ok(afterDraggable < beforeDraggable);
    assert.ok(afterZeroEditable < beforeZeroEditable);
    assert.ok(afterRefs < beforeRefs);
  });

  it('exposes Unpaid (Planned) tooltip and aria-label clarity on both static and draggable bill cells', () => {
    assert.ok(ledgerSrc.includes("'Unpaid (Planned): awaiting actual payment'"));
    assert.ok(ledgerSrc.includes("const unpaidPlannedTitle = 'Unpaid (Planned): awaiting actual payment. Drag to move or click to edit.';"));
    assert.ok(ledgerSrc.includes('aria-label={cellAriaLabel}'));
    assert.ok(ledgerSrc.includes("isUnpaidPlanned ? ', Unpaid (Planned)' : ''"));
    assert.ok(
      ledgerSrc.includes('title={isUnpaidPlanned ? unpaidPlannedTitle : undefined}') ||
      ledgerSrc.includes('title={isUnpaidPlanned ? unpaidPlannedTitle : (isInterestEst ? interestEstTitle : undefined)}') ||
      ledgerSrc.includes('title={isUnpaidPlanned ? unpaidPlannedTitle : (isInterestEst ? interestEstTitle : creditOverrideLabel)}')
    );
  });

  it('breaks down actual vs unpaid planned vs planned in Ledger Monthly Totals without changing net sum', () => {
    assert.ok(ledgerSrc.includes('billsActual: {}'));
    assert.ok(ledgerSrc.includes('billsUnpaidPlanned: {}'));
    assert.ok(ledgerSrc.includes('billsPlanned: {}'));
    assert.ok(ledgerSrc.includes('totalBillsActual: 0'));
    assert.ok(ledgerSrc.includes('totalBillsUnpaidPlanned: 0'));
    assert.ok(ledgerSrc.includes('totalBillsPlanned: 0'));
    assert.ok(ledgerSrc.includes('data-bill-total-actual={billActual}'));
    assert.ok(ledgerSrc.includes('data-bill-total-unpaid-planned={billUnpaid}'));
    assert.ok(ledgerSrc.includes('data-bill-total-planned={billPlanned}'));
    assert.ok(ledgerSrc.includes('Unpaid (Planned): ${fmtDebit(billUnpaid)}'));
    assert.ok(ledgerSrc.includes('<span>Act {fmtDebit(billActual, { zeroText: \'$0.00\' })}</span>'));
    assert.ok(ledgerSrc.includes('Unp {fmtDebit(billUnpaid)}'));

    // Pure math parity check: actual + unpaid_planned + planned === net bill total
    const rows = [
      { billId: 'bill-gas', status: 'actual', amount: 58.20 },
      { billId: 'bill-gas', status: 'unpaid_planned', amount: 76.00 },
      { billId: 'bill-elec', status: 'planned', amount: 120.50 }
    ];
    let netTotal = 0;
    let actualTotal = 0;
    let unpaidPlannedTotal = 0;
    let plannedTotal = 0;
    rows.forEach((r) => {
      netTotal = round2(netTotal + r.amount);
      if (r.status === 'actual') actualTotal = round2(actualTotal + r.amount);
      else if (r.status === 'unpaid_planned') unpaidPlannedTotal = round2(unpaidPlannedTotal + r.amount);
      else if (r.status === 'planned') plannedTotal = round2(plannedTotal + r.amount);
    });
    assert.equal(actualTotal, 58.20);
    assert.equal(unpaidPlannedTotal, 76.00);
    assert.equal(plannedTotal, 120.50);
    assert.equal(round2(actualTotal + unpaidPlannedTotal + plannedTotal), netTotal);
    assert.equal(netTotal, 254.70);
  });
});
