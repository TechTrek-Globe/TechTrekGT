import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getBaselinePeriodsPerMonth,
  toMonthlyBudgetAmount,
  toPerPaycheckBudgetAmount,
  getAmountPerPaycheck,
  getPersonBillPerPaycheckPortionForAccount,
  getAccountSaveExtraPersonPortion
} from '../src/utils/paydayUtils.js';

import {
  applyBucketRoutingAndSpillover,
  buildAccountStartingBalancePatch,
  calculateRunningBalanceAsOf
} from '../src/utils/ledgerEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('P2 Decision 2 Option A: Baseline per-pay budgeting convention', () => {
  test('baseline periods per month match MONTHLY_DISPLAY_PERIODS', () => {
    assert.strictEqual(getBaselinePeriodsPerMonth('weekly'), 4);
    assert.strictEqual(getBaselinePeriodsPerMonth('bi-weekly'), 2);
    assert.strictEqual(getBaselinePeriodsPerMonth('biweekly'), 2);
    assert.strictEqual(getBaselinePeriodsPerMonth('semi-monthly'), 2);
    assert.strictEqual(getBaselinePeriodsPerMonth('monthly'), 1);
  });

  test('toMonthlyBudgetAmount and toPerPaycheckBudgetAmount are exact round-trip inverses', () => {
    const cases = [
      { freq: 'bi-weekly', perPay: 11.25, monthly: 22.5 },
      { freq: 'semi-monthly', perPay: 600.01, monthly: 1200.02 },
      { freq: 'weekly', perPay: 25.5, monthly: 102 },
      { freq: 'monthly', perPay: 1450.75, monthly: 1450.75 }
    ];
    for (const c of cases) {
      assert.strictEqual(toMonthlyBudgetAmount(c.perPay, c.freq), c.monthly);
      assert.strictEqual(toPerPaycheckBudgetAmount(c.monthly, c.freq), c.perPay);
    }
  });

  test('getAmountPerPaycheck uses baseline 48/yr for weekly and 24/yr for bi-weekly', () => {
    assert.strictEqual(getAmountPerPaycheck(100, 'monthly', 'weekly'), 25);
    assert.strictEqual(getAmountPerPaycheck(1200, 'annual', 'weekly'), 25);
    assert.strictEqual(getAmountPerPaycheck(1000, 'monthly', 'bi-weekly'), 500);
    assert.strictEqual(getAmountPerPaycheck(1000, 'monthly', 'semi-monthly'), 500);
    assert.strictEqual(getAmountPerPaycheck(1200, 'annual', 'monthly'), 100);
  });

  test('getPersonBillPerPaycheckPortionForAccount divides weekly by 4 and bi-weekly by 2', () => {
    const makeBudget = (freq) => ({
      people: [{ id: 'p1', name: 'Alex', payFrequency: freq }],
      accounts: [{ id: 'a1', name: 'Checking' }],
      bills: [{ id: 'b1', accountId: 'a1', amount: 400, period: 'Monthly', splits: { p1: 100 } }]
    });
    assert.strictEqual(getPersonBillPerPaycheckPortionForAccount({ id: 'p1', payFrequency: 'weekly' }, 'a1', makeBudget('weekly')), 100);
    assert.strictEqual(getPersonBillPerPaycheckPortionForAccount({ id: 'p1', payFrequency: 'bi-weekly' }, 'a1', makeBudget('bi-weekly')), 200);
    assert.strictEqual(getPersonBillPerPaycheckPortionForAccount({ id: 'p1', payFrequency: 'semi-monthly' }, 'a1', makeBudget('semi-monthly')), 200);
    assert.strictEqual(getPersonBillPerPaycheckPortionForAccount({ id: 'p1', payFrequency: 'monthly' }, 'a1', makeBudget('monthly')), 400);
  });

  test('getAccountSaveExtraPersonPortion matches baseline monthly deposit minus monthly bills', () => {
    const budget = {
      people: [{ id: 'p1', name: 'Alex', payFrequency: 'weekly', netPerPay: 500 }],
      accounts: [{ id: 'a1', name: 'Checking' }],
      bills: [{ id: 'b1', accountId: 'a1', amount: 300, period: 'Monthly', splits: { p1: 100 } }],
      fundingGoals: [{ id: 'g1', contributorId: 'p1', accountId: 'a1', amountPerPay: 100 }]
    };
    // Weekly: 100 * 4 = 400 monthly deposit - 300 monthly bills = 100 surplus
    assert.strictEqual(getAccountSaveExtraPersonPortion(budget.accounts[0], budget.people[0], budget), 100);
  });

  test('DashboardView keeps annualized getMonthlyNetIncome with label/tooltip and aligns targets/deposits to baseline helpers', () => {
    const budgetCtx = readRel('src/context/BudgetMetadataContext.jsx');
    assert.match(budgetCtx, /if \(person\.payFrequency === 'bi-weekly'\) return round2\(\(net \* 26\) \/ 12\);/);
    assert.match(budgetCtx, /if \(person\.payFrequency === 'weekly'\) return round2\(\(net \* 52\) \/ 12\);/);

    const dash = readRel('src/components/DashboardView.jsx');
    assert.match(dash, /toMonthlyBudgetAmount/);
    assert.match(dash, /toPerPaycheckBudgetAmount/);
    assert.match(dash, /Annualized average \(Net \/ Pay/);
    assert.match(dash, /Monthly Net\{\(p\.payFrequency === 'bi-weekly' \|\| p\.payFrequency === 'weekly'\) \? ' \(avg\)' : ''\}:/);
    assert.doesNotMatch(dash, /\(perPaycheck \* 26\) \/ 12/);
    assert.doesNotMatch(dash, /\(portionAmt \* 12\) \/ 26/);
  });

  test('AccountTransferSummary uses baseline helpers, round2, and fixes monthly paycheck mode bug', () => {
    const src = readRel('src/components/AccountTransferSummary.jsx');
    assert.match(src, /toMonthlyBudgetAmount\(perPaycheckDeposit, p\.payFrequency\)/);
    assert.match(src, /toPerPaycheckBudgetAmount\(monthlyPortion, p\.payFrequency\)/);
    assert.match(src, /earnerPortions\[p\.id\] = round2\(parseMoney\(rawPortion, 0\)\);/);
    assert.doesNotMatch(src, /Math\.round\(rawPortion \* 100\) \/ 100/);
  });

  test('MainBudgetView uses round2, toPerPaycheckBudgetAmount, tooltip, and zero em dashes', () => {
    const src = readRel('src/components/MainBudgetView.jsx');
    assert.match(src, /toPerPaycheckBudgetAmount\(monthlyCost, 'bi-weekly'\)/);
    assert.match(src, /toPerPaycheckBudgetAmount\(accountTotal, 'bi-weekly'\)/);
    assert.match(src, /title="Baseline 2 paychecks\/month \(Monthly \/ 2\)"/);
    assert.doesNotMatch(src, /\u2014/);
  });
});

describe('P2 Decision 3 Option A: Bucket routing and bidirectional spillover', () => {
  test('Interest (+ and -) routes strictly to Reg without affecting Extra', () => {
    const pos = applyBucketRoutingAndSpillover({
      runningReg: 100, runningExtra: 50, regCredits: 0, dayBills: 0, interestAmt: 2.35, extraAdd: 0, otherAmt: 0, showExtra: true
    });
    assert.deepStrictEqual(pos, { regEnding: 102.35, extraEnding: 50, totalEnd: 152.35, spilloverToReg: 0, spilloverToExtra: 0 });

    const neg = applyBucketRoutingAndSpillover({
      runningReg: 100, runningExtra: 50, regCredits: 0, dayBills: 0, interestAmt: -12.5, extraAdd: 0, otherAmt: 0, showExtra: true
    });
    assert.deepStrictEqual(neg, { regEnding: 87.5, extraEnding: 50, totalEnd: 137.5, spilloverToReg: 0, spilloverToExtra: 0 });
  });

  test('Other routes to Extra when enabled and falls back to Reg when disabled', () => {
    const extraOn = applyBucketRoutingAndSpillover({
      runningReg: 100, runningExtra: 50, regCredits: 0, dayBills: 0, interestAmt: 0, extraAdd: 0, otherAmt: -20, showExtra: true
    });
    assert.deepStrictEqual(extraOn, { regEnding: 100, extraEnding: 30, totalEnd: 130, spilloverToReg: 0, spilloverToExtra: 0 });

    const extraOff = applyBucketRoutingAndSpillover({
      runningReg: 100, runningExtra: 0, regCredits: 0, dayBills: 0, interestAmt: 0, extraAdd: 0, otherAmt: -20, showExtra: false
    });
    assert.deepStrictEqual(extraOff, { regEnding: 80, extraEnding: 0, totalEnd: 80, spilloverToReg: 0, spilloverToExtra: 0 });
  });

  test('Extra-to-Reg spillover covers Reg bill deficit', () => {
    const res = applyBucketRoutingAndSpillover({
      runningReg: 100, runningExtra: 200, regCredits: 0, dayBills: 175.25, interestAmt: 0, extraAdd: 0, otherAmt: 0, showExtra: true
    });
    assert.deepStrictEqual(res, { regEnding: 0, extraEnding: 124.75, totalEnd: 124.75, spilloverToReg: 75.25, spilloverToExtra: 0 });
    assert.strictEqual(Object.is(res.regEnding, -0), false);
  });

  test('Reg-to-Extra spillover covers negative Other debit exceeding Extra', () => {
    const res = applyBucketRoutingAndSpillover({
      runningReg: 300, runningExtra: 40, regCredits: 0, dayBills: 0, interestAmt: 0, extraAdd: 0, otherAmt: -110.5, showExtra: true
    });
    assert.deepStrictEqual(res, { regEnding: 229.5, extraEnding: 0, totalEnd: 229.5, spilloverToReg: 0, spilloverToExtra: 70.5 });
    assert.strictEqual(Object.is(res.extraEnding, -0), false);
  });

  test('calculateRunningBalanceAsOf matches applyBucketRoutingAndSpillover across multi-day scenario', () => {
    const metadataState = {
      accounts: [{
        id: 'acc-1',
        name: 'Checking',
        startingBalance: 200,
        extraStartingBalance: 50,
        enableExtraSavings: true,
        startDate: '2026-05-01',
        balanceAsOfDate: '2026-05-01'
      }],
      people: [],
      bills: [{ id: 'b1', accountId: 'acc-1', amount: 260, period: 'Monthly', dueDay: 3, splits: {} }]
    };
    const dailyMatrix = {
      'acc-1_2026-05_1_interest_amount': 5.15,
      'acc-1_2026-05_2_other_amount': -80 // 50 - 80 = -30 -> 30 pulled from Reg (205.15 -> 175.15, Extra -> 0)
      // Day 3: Bill 260 -> Reg 175.15 - 260 = -84.85, Extra 0 -> totalEnd -84.85
    };
    const bal = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-1',
      targetDate: '2026-05-03',
      metadataState,
      dailyMatrix,
      detailed: true,
      todayStr: '2026-05-10'
    });
    assert.strictEqual(bal.regEnding, -84.85);
    assert.strictEqual(bal.extraEnding, 0);
    assert.strictEqual(bal.totalEnd, -84.85);
  });

  test('LedgerView consumes applyBucketRoutingAndSpillover and exposes spillover tooltips', () => {
    const src = readRel('src/components/LedgerView.jsx');
    assert.match(src, /applyBucketRoutingAndSpillover\(/);
    assert.match(src, /Other credits\/debits \(routes to Extra; excess debits spill into Reg when Reg > 0\)\./);
    assert.match(src, /from Extra to cover deficit/);
    assert.match(src, /Transferred \$\{fmtMoney\(row\.spilloverToExtra\)\} to cover Extra deficit/);
    assert.match(src, /from Reg to cover deficit/);
    assert.match(src, /Transferred \$\{fmtMoney\(row\.spilloverToReg\)\} to cover Reg deficit/);
  });
});

describe('P2-B / P2-C / P2-D: Backlog hardening', () => {
  test('buildAccountStartingBalancePatch synchronizes starting balances and importedLedgerRows with round2', () => {
    const acc = {
      id: 'acc-1',
      startingBalance: 100.1,
      extraStartingBalance: 20.2,
      enableExtraSavings: true,
      importedLedgerRows: {
        '2026-01-01': { regBeg: 100.1, extraBeg: 20.2, totalBeg: 120.3, regEnding: 110.1, extraEnding: 20.2, totalEnding: 130.3 },
        '2026-01-02': { regBeg: 110.1, extraBeg: 20.2, totalBeg: 130.3, regEnding: 90.1, extraEnding: 25.2, totalEnding: 115.3 }
      }
    };
    const patch = buildAccountStartingBalancePatch(acc, {
      startingBalance: 105.3,
      extraStartingBalance: 20.2,
      startDate: '2026-01-01'
    });
    assert.strictEqual(patch.startingBalance, 105.3);
    assert.strictEqual(patch.extraStartingBalance, 20.2);
    assert.strictEqual(patch.startDate, '2026-01-01');
    assert.strictEqual(patch.balanceAsOfDate, '2026-01-01');
    assert.strictEqual(patch.importedLedgerRows['2026-01-01'].totalBeg, 125.5);
    assert.strictEqual(patch.importedLedgerRows['2026-01-01'].regEnding, 115.3);
    assert.strictEqual(patch.importedLedgerRows['2026-01-02'].regBeg, 115.3);
    assert.strictEqual(patch.importedLedgerRows['2026-01-02'].totalEnding, 120.5);

    const ledgerSrc = readRel('src/components/LedgerView.jsx');
    const panelSrc = readRel('src/components/settings/AccountsPeoplePanel.jsx');
    assert.match(ledgerSrc, /buildAccountStartingBalancePatch\(/);
    assert.match(panelSrc, /buildAccountStartingBalancePatch\(/);
  });

  test('TurnstileWidget handles script error and clears 5s timeout on load and unmount', () => {
    const src = readRel('src/components/TurnstileWidget.jsx');
    assert.match(src, /addEventListener\('load', handleScriptLoad\)/);
    assert.match(src, /addEventListener\('error', reportLoadError\)/);
    assert.match(src, /removeEventListener\('load', handleScriptLoad\)/);
    assert.match(src, /removeEventListener\('error', reportLoadError\)/);
    assert.match(src, /clearLoadTimers\(\)/);
    assert.match(src, /if \(!window\.turnstile\) \{\s*reportLoadError\(\);/);
  });

  test('InviteClaim renders TurnstileWidget and forwards turnstileToken', () => {
    const src = readRel('src/components/InviteClaim.jsx');
    assert.match(src, /import \{ TurnstileWidget \} from '\.\/TurnstileWidget'/);
    assert.match(src, /<TurnstileWidget/);
    assert.match(src, /turnstileToken \|\| null/);
  });

  test('stale duplicate docs 03_features_4.md and 04_state_4.md are removed', () => {
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'docs/03_features_4.md')), false);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'docs/04_state_4.md')), false);
  });
});
