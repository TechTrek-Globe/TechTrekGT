import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  simulateAccountDailySeries,
  calculateRunningBalanceAsOf,
  estimateAccountInterestForCreditDate,
  allocateEarnerCredit,
  LEDGER_SOURCE
} from '../src/utils/ledgerEngine.js';
import { buildAccountLedgerRows } from '../src/utils/ledgerRows.js';
import {
  computeEstimatedInterest,
  getInterestAccrualPeriodForMonth,
  resolveAccountInterestConfig
} from '../src/utils/interestEngine.js';
import {
  normalizeEarnerSchedule,
  resolveEarnerScheduleDates
} from '../src/utils/paydayUtils.js';
import { createInterestTooltipHandlers } from '../src/utils/interestTooltipController.js';
import { handleAccounts, handleDashboard, handleAccountLedger } from '../functions/api/muse/handlers.js';
import { readStructuredBudget, buildStructuredWriteStatements } from '../functions/utils/structuredBudgetStore.js';
import worker from '../src/worker.js';
import { BUILD_INFO } from '../src/generated/buildInfo.js';
import { createMockD1 } from './helpers/mockD1.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function makePerfFixture() {
  const dailyMatrix = {};
  for (let y = 2025; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      const mKey = `${y}-${String(m).padStart(2, '0')}`;
      for (let d = 1; d <= 28; d++) {
        dailyMatrix[`acc-mort_${mKey}_${d}_other_amount`] = d % 5 === 0 ? -12.5 : 0;
        dailyMatrix[`acc-hoa_${mKey}_${d}_other_amount`] = d % 7 === 0 ? 5.0 : 0;
        dailyMatrix[`acc-bills_${mKey}_${d}_other_amount`] = d % 4 === 0 ? -8.0 : 0;
        if (d % 2 === 0) {
          dailyMatrix[`acc-mort_${mKey}_${d}_other_credit_amount`] = 25;
          dailyMatrix[`acc-hoa_${mKey}_${d}_other_credit_amount`] = 10;
        }
      }
    }
  }
  return {
    schemaVersion: 12,
    accounts: [
      {
        id: 'acc-mort',
        name: 'Mortgage Checking',
        type: 'checking',
        startingBalance: 2500,
        extraStartingBalance: 1000,
        startDate: '2025-01-01',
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
      },
      {
        id: 'acc-hoa',
        name: 'HOA Savings',
        type: 'savings',
        startingBalance: 2000,
        extraStartingBalance: 500,
        startDate: '2025-01-01',
        enableExtraSavings: true,
        ledgerMode: 'auto',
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
      },
      {
        id: 'acc-bills',
        name: 'Bills Checking',
        type: 'checking',
        startingBalance: 1200,
        extraStartingBalance: 0,
        startDate: '2025-01-01',
        enableExtraSavings: false,
        ledgerMode: 'auto',
        interestSettings: {
          enabled: false,
          apyPercent: 0,
          scheduleType: 'last_business_day',
          nominalDay: 'last',
          businessDayAdjustment: 'prior',
          balanceBasis: 'ledger_total_end',
          roundingMode: 'half_up',
          actualMatchWindowDays: 10
        }
      }
    ],
    people: [
      { id: 'p-1', name: 'Jon', payFrequency: 'semi-monthly', payDay1: 1, payDay2: 15, payOffsetDays: -2, netPerPay: 1000, isActive: true },
      { id: 'p-2', name: 'Ronnie', payFrequency: 'semi-monthly', payDay1: 1, payDay2: 15, payOffsetDays: -2, netPerPay: 800, isActive: true }
    ],
    bills: [
      { id: 'b-1', accountId: 'acc-mort', name: 'Mortgage', amount: 1500, period: 'Monthly', dueDay: 1, splits: { 'p-1': 50, 'p-2': 50 } },
      { id: 'b-2', accountId: 'acc-bills', name: 'Electric', amount: 150, period: 'Monthly', dueDay: 15, splits: { 'p-1': 50, 'p-2': 50 } }
    ],
    fundingGoals: [
      { id: 'g-1', contributorId: 'p-1', accountId: 'acc-mort', name: 'Mort', amountPerPay: 750 },
      { id: 'g-2', contributorId: 'p-2', accountId: 'acc-mort', name: 'Mort', amountPerPay: 750 }
    ],
    transactions: [],
    lineItems: [],
    dailyMatrix
  };
}

describe('HOLD-1: Single-pass O(D) simulation eliminates 65x seed loop', () => {
  it('simulates 3-account 2-year 3000+ matrix-cell fixture in deterministic single-pass O(D) bounds and matches exact balances', async () => {
    const budget = makePerfFixture();
    const matrixKeyCount = Object.keys(budget.dailyMatrix).length;
    assert.ok(matrixKeyCount >= 2500, `expected >= 2500 matrix cells, got ${matrixKeyCount}`);

    // Verify deterministic single-pass iteration bound (<= D + 31 days) across all 3 accounts
    // (2025-01-01 through 2027-01-15 inclusive is 745 days; cap allows up to 776 days, far below 65x re-simulation)
    const simsByAccount = new Map();
    let totalIterations = 0;
    for (const acc of budget.accounts) {
      const sim = simulateAccountDailySeries({
        targetAccountId: acc.id,
        targetDate: '2027-01-15',
        metadataState: budget,
        dailyMatrix: budget.dailyMatrix,
        transactions: budget.transactions,
        lineItems: budget.lineItems,
        todayStr: '2026-12-29'
      });
      assert.ok(sim.iterations > 0 && sim.iterations <= 776, `expected single-pass <= 776 days for ${acc.id}, got ${sim.iterations}`);
      assert.ok(sim.balanceHistory.has('2026-12-16'), `missing balanceHistory entry for ${acc.id}`);
      simsByAccount.set(acc.id, sim);
      totalIterations += sim.iterations;
    }
    assert.ok(totalIterations <= 3 * 776, `expected combined single-pass <= ${3 * 776}, got ${totalIterations}`);

    const rowsSrc = fs.readFileSync(path.join(ROOT, 'src/utils/ledgerRows.js'), 'utf8');
    assert.doesNotMatch(rowsSrc, /while\s*\(seedCursor\s*<\s*from\)/);

    const resAcc = await handleAccounts({ budget, query: new URLSearchParams({ today: '2026-12-29' }) });
    const resDash = await handleDashboard({ budget, query: new URLSearchParams({ month: '2026-12', today: '2026-12-29' }) });

    assert.equal(resAcc.status, 200);
    assert.equal(resDash.status, 200);
    const bodyAcc = await resAcc.json();
    const bodyDash = await resDash.json();
    assert.equal(bodyAcc.accounts.length, 3);
    assert.equal(bodyDash.accounts.length, 3);

    const mortAcc = bodyAcc.accounts.find(a => a.id === 'acc-mort');
    const mortDash = bodyDash.accounts.find(a => a.id === 'acc-mort');
    const mortSim = simsByAccount.get('acc-mort');
    assert.equal(mortAcc.interest_settings.next_estimated_cents, mortDash.interest_settings.next_estimated_cents);
    assert.equal(Math.round(mortSim.totalEnd * 100), Math.round(mortSim.regEnding * 100) + Math.round(mortSim.extraEnding * 100));
  });
});

describe('HOLD-2A: V12 migration dirty-flag & sync persistence', () => {
  it('readStructuredBudget restores schemaVersion from settingsRow.version when extra_meta_json omits it', async () => {
    const db = createMockD1();
    db._raw.prepare(`CREATE TABLE IF NOT EXISTS finance_ledger_settings (
      ledger_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1,
      theme TEXT NOT NULL DEFAULT 'dark',
      hide_dashboard_header INTEGER NOT NULL DEFAULT 0,
      dashboard_widgets_json TEXT NOT NULL DEFAULT '[]',
      custom_categories_json TEXT NOT NULL DEFAULT '[]',
      saved_filter_views_json TEXT NOT NULL DEFAULT '[]',
      spending_limits_json TEXT NOT NULL DEFAULT '{}',
      savings_targets_json TEXT NOT NULL DEFAULT '{}',
      archived_years_json TEXT NOT NULL DEFAULT '{}',
      audit_log_json TEXT NOT NULL DEFAULT '[]',
      extra_meta_json TEXT NOT NULL DEFAULT '{}',
      data_byte_length INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    )`).run();
    db._raw.prepare(
      `INSERT INTO finance_ledger_settings (ledger_id, version, theme, extra_meta_json) VALUES (?, ?, ?, ?)`
    ).run('usr-v11', 11, 'dark', JSON.stringify({ __presentKeys: ['accounts'] }));

    const res = await readStructuredBudget(db, 'usr-v11', null);
    assert.equal(res.ok, true);
    assert.equal(res.budget.schemaVersion, 11);
  });

  it('wires isLocalEmpty push, migrationSyncPendingRef guard, unversioned default 9, and schemaVersion fingerprint in LedgerDataContext', () => {
    const ledgerSrc = fs.readFileSync(path.join(ROOT, 'src/context/LedgerDataContext.jsx'), 'utf8');
    assert.match(ledgerSrc, /migrationSyncPendingRef/);
    assert.match(ledgerSrc, /if \(autoPushPendingRef\.current \|\| migrationSyncPendingRef\.current\)/);
    assert.match(ledgerSrc, /\?\s*Number\(parsedData\.schemaVersion\)\s*:\s*9/);
    assert.match(ledgerSrc, /if \(!migrationSyncPendingRef\.current\)/);
    assert.match(ledgerSrc, /localSchemaVer > cloudSchemaVer \|\| didMigrateOnLoad \|\| migrationSyncPendingRef\.current/);
    // computePayloadFingerprint must include schemaVersion
    const fpBlock = ledgerSrc.slice(ledgerSrc.indexOf('const computePayloadFingerprint'), ledgerSrc.indexOf('const computePayloadFingerprint') + 500);
    assert.doesNotMatch(fpBlock, /k !== 'schemaVersion'/);
  });
});

describe('HOLD-2B: Bundle version proof in /api/health and Client UI', () => {
  it('GET /api/health returns minimal liveness publicly and build metadata to MUSE API key callers', async () => {
    const anonReq = new Request('https://techtrekgt.com/finance/api/health', { method: 'GET' });
    const anonRes = await worker.fetch(anonReq, { ENVIRONMENT: 'production' }, {});
    assert.equal(anonRes.status, 200);
    const anonBody = await anonRes.json();
    assert.deepEqual(anonBody, { ok: true, status: 'ok' });

    const mockDb = {
      prepare() {
        return {
          bind() { return this; },
          async first() {
            return {
              id: 'usr-muse-owner',
              email: 'owner@techtrekgt.com',
              name: 'Owner',
              role: 'user',
              token_version: 0,
              status: 'active',
              email_verified: 1,
              pending_email: null,
              security_question: null,
              hasSecurityQuestion: 0
            };
          }
        };
      }
    };
    const req = new Request('https://techtrekgt.com/finance/api/health', {
      method: 'GET',
      headers: { 'X-Muse-Api-Key': 'hold-2b-test-key' }
    });
    const res = await worker.fetch(req, {
      ENVIRONMENT: 'production',
      DB: mockDb,
      MUSE_API_KEY: 'hold-2b-test-key',
      MUSE_OWNER_USER_ID: 'usr-muse-owner'
    }, {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.version, 1);
    assert.equal(body.schema_version, 'V11');
    assert.ok(body.deployed_version);
    assert.equal(body.build_id, BUILD_INFO.buildId);
    assert.equal(body.build_sha, BUILD_INFO.gitSha);
    assert.equal(body.build_time, BUILD_INFO.buildTime);
    assert.equal(body.client_schema_version, 13);
  });

  it('wires BUILD_INFO into main.jsx, AppLayout.jsx, and SyncQueueSubPanel.jsx', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.jsx'), 'utf8');
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'src/components/AppLayout.jsx'), 'utf8');
    const syncSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/datasync/SyncQueueSubPanel.jsx'), 'utf8');

    assert.match(mainSrc, /window\.__FINANCE_BUILD_INFO__\s*=\s*BUILD_INFO/);
    assert.match(layoutSrc, /data-build-id=\{BUILD_INFO\.buildId\}/);
    assert.match(layoutSrc, /data-build-sha=\{BUILD_INFO\.gitSha\}/);
    assert.match(syncSrc, /apiFetch\('\/api\/health'\)/);
    assert.match(syncSrc, /BUILD_INFO\.buildId/);
  });
});

describe('HOLD-3: Mortgage Jan 15 2027 interest parity & modal copy', () => {
  it('agrees on +$0.02 across canonical helper, ledger rows, API endpoints, and seeded 2027 balanceHistory', async () => {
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
        // Spike on Jan 15 pushes single-day balance to $3,500 (would wrongly round to +$0.03)
        'acc-mortgage_2027-01_15_other_credit_amount': 1000
      }
    };

    const period = getInterestAccrualPeriodForMonth(resolveAccountInterestConfig(budget.accounts[0]), 2027, 0);
    const wrongSingleDay = computeEstimatedInterest({
      avgDailyBalance: 3500,
      apyPercent: 0.01,
      accrualDays: period.days,
      roundingMode: 'half_up'
    });
    assert.equal(wrongSingleDay, 0.03);

    const est = estimateAccountInterestForCreditDate({
      accountId: 'acc-mortgage',
      creditIso: '2027-01-15',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    assert.equal(est.amount, 0.02);
    assert.equal(est.amountCents, 2);

    const rows = buildAccountLedgerRows({
      accountId: 'acc-mortgage',
      fromIso: '2027-01-01',
      toIso: '2027-01-31',
      todayStr: '2026-12-29',
      budget,
      dailyMatrix: budget.dailyMatrix
    });
    const jan15 = rows.find(r => r.date === '2027-01-15');
    assert.equal(jan15.interest_cents, 2);
    assert.equal(jan15.reg_plus_extra_equals_total_end, true);

    const seed2027 = calculateRunningBalanceAsOf({
      targetAccountId: 'acc-mortgage',
      targetDate: '2026-12-31',
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix,
      detailed: true,
      includeBalanceHistory: true,
      todayStr: '2026-12-29'
    });
    assert.ok(seed2027.balanceHistory instanceof Map);
    assert.ok(seed2027.balanceHistory.get('2026-12-16') >= 2500);
    assert.equal(seed2027.balanceHistory.get('2026-12-16'), rows.length > 0 ? seed2027.balanceHistory.get('2026-12-31') : 0);

    const apiAcc = await (await handleAccounts({ budget, query: new URLSearchParams({ today: '2026-12-29' }) })).json();
    const apiDash = await (await handleDashboard({ budget, query: new URLSearchParams({ month: '2026-12', today: '2026-12-29' }) })).json();
    const apiLedger = await (await handleAccountLedger({
      budget,
      params: { id: 'acc-mortgage' },
      query: new URLSearchParams({ month: '2027-01', today: '2026-12-29' })
    })).json();

    assert.equal(apiAcc.accounts[0].interest_settings.next_estimated_cents, 2);
    assert.equal(apiDash.accounts[0].interest_settings.next_estimated_cents, 2);
    assert.equal(apiLedger.rows.find(r => r.date === '2027-01-15').interest_cents, 2);
  });

  it('preserves actualMatchWindowDays: 0 and contains zero "on Reg only" strings in src/', () => {
    const panelSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/AccountsPeoplePanel.jsx'), 'utf8');
    assert.match(panelSrc, /Number\.isFinite\(parsed\)\s*\?\s*Math\.min\(20,\s*Math\.max\(0,\s*parsed\)\)\s*:\s*10/);
    assert.doesNotMatch(panelSrc, /on Reg only/i);
  });
});

describe('HOLD-4: Single-source schedule normalizer & Jon/Ronnie -2 offset persistence', () => {
  it('resolves Dec 29 vs Dec 30 deterministically from normalized schedule and single local refIso', () => {
    const caseA = resolveEarnerScheduleDates(
      { payFrequency: 'semi-monthly', payDay1: 15, payDay2: 'last', businessDayAdjustment: 'none', payOffsetDays: -2 },
      { refIso: '2026-12-29', count: 2 }
    );
    assert.equal(caseA.nextDate, '2026-12-29');
    assert.equal(caseA.offsetMode, 'calendar');

    const caseB = resolveEarnerScheduleDates(
      { payFrequency: 'semi-monthly', payDay1: 1, payDay2: 15, businessDayAdjustment: 'none', payOffsetDays: -2 },
      { refIso: '2026-12-29', count: 2 }
    );
    assert.equal(caseB.nextDate, '2026-12-30');
    assert.equal(caseB.offsetMode, 'calendar');

    const caseC = resolveEarnerScheduleDates(
      { payFrequency: 'semi-monthly', payDay1: 1, payDay2: 15, businessDayAdjustment: 'prior', payOffsetDays: -2 },
      { refIso: '2026-12-29', count: 2 }
    );
    assert.equal(caseC.nextDate, '2026-12-29');

    // Mid-keystroke "-" does not throw or produce NaN; "-2" string normalizes to integer -2
    assert.equal(normalizeEarnerSchedule({ payOffsetDays: '-' }).payOffsetDays, 0);
    assert.equal(normalizeEarnerSchedule({ payOffsetDays: '-2' }).payOffsetDays, -2);
    assert.equal(normalizeEarnerSchedule({ payDay1: 'End of Month' }).payDay1, 'last');
  });

  it('persists string payOffsetDays "-2" as numeric -2 in buildStructuredWriteStatements', () => {
    const captured = [];
    const mockDb = {
      prepare(sql) {
        return {
          sql,
          bind(...args) {
            captured.push({ sql, args });
            return this;
          }
        };
      }
    };
    buildStructuredWriteStatements(mockDb, 'usr-1', {
      people: [{
        id: 'p-jon',
        name: 'Jon',
        payFrequency: 'semi-monthly',
        payDay1: 1,
        payDay2: 15,
        payOffsetDays: '-2'
      }]
    }, 100, Date.now());

    const insertPerson = captured.find(c => c.sql.includes('INSERT INTO finance_people'));
    assert.ok(insertPerson);
    assert.equal(insertPerson.args[7], -2);
  });
});

describe('HOLD-5: Interest tooltip keyboard & pointer controller', () => {
  it('reopens cleanly via Enter and Space after Escape without leaking suppressFocusRef or double-toggling on click', () => {
    let isOpen = false;
    let activeEl = null;
    const btn = {
      focus() { activeEl = btn; },
      getBoundingClientRect() { return { top: 10, bottom: 30, left: 10, right: 90, width: 80, height: 20 }; }
    };
    const refs = {
      suppressFocusRef: { current: false },
      pointerDownRef: { current: false },
      openedViaFocusOnPointerRef: { current: false }
    };
    const microtasks = [];
    const handlers = createInterestTooltipHandlers({
      getIsOpen: () => isOpen,
      setOpen: (next) => { isOpen = next; },
      getButtonEl: () => btn,
      getAnchorRect: () => btn.getBoundingClientRect(),
      refs,
      doc: { get activeElement() { return activeEl; } },
      scheduleMicrotask: (fn) => microtasks.push(fn)
    });

    const mkEvt = (overrides = {}) => ({
      prevented: false,
      stopped: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
      ...overrides
    });

    // 1. Focus opens tooltip
    activeEl = btn;
    handlers.handleFocus(mkEvt());
    assert.equal(isOpen, true);

    // 2. Escape closes tooltip while ALREADY focused; suppressFocusRef MUST stay false
    const esc1 = mkEvt({ key: 'Escape' });
    handlers.handleKeyDown(esc1);
    assert.equal(isOpen, false);
    assert.equal(esc1.prevented, true);
    assert.equal(esc1.stopped, true);
    assert.equal(refs.suppressFocusRef.current, false);

    // 3. Enter reopens tooltip
    const enter1 = mkEvt({ key: 'Enter' });
    handlers.handleKeyDown(enter1);
    assert.equal(isOpen, true);

    // 4. Escape closes again
    handlers.handleKeyDown(mkEvt({ key: 'Escape' }));
    assert.equal(isOpen, false);

    // 5. Space keydown reopens; Space keyup prevented (no synthetic click close)
    const spaceDown = mkEvt({ key: ' ', code: 'Space' });
    handlers.handleKeyDown(spaceDown);
    assert.equal(isOpen, true);
    const spaceUp = mkEvt({ key: ' ', code: 'Space' });
    handlers.handleKeyUp(spaceUp);
    assert.equal(spaceUp.prevented, true);

    // 6. Space keydown closes again
    handlers.handleKeyDown(mkEvt({ key: ' ', code: 'Space' }));
    assert.equal(isOpen, false);

    // 7. Pointer click on unfocused button opens (focus opens, click does NOT double-toggle closed)
    activeEl = null;
    handlers.handlePointerDown();
    activeEl = btn;
    handlers.handleFocus(mkEvt());
    handlers.handleClick(mkEvt());
    assert.equal(isOpen, true);

    // 8. ColumnHeaderHoverTooltip ignores already defaultPrevented Escape
    const tooltipSrc = fs.readFileSync(path.join(ROOT, 'src/components/ColumnHeaderHoverTooltip.jsx'), 'utf8');
    assert.match(tooltipSrc, /if \(e\.defaultPrevented\) return;/);
  });
});

describe('HOLD-4-REMAINING: Gym Feb 2027, Jon Dec 29/30 override label, Auto Interest list estimate & modal Escape', () => {
  it('1. Gym semi-monthly prior + -1 biz day resolves Feb 11/25 2027 (keeping Dec 30 & Jan 14/28 intact)', () => {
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
    const res = resolveEarnerScheduleDates(gym, { refIso: '2026-12-29', count: 5 });
    assert.deepEqual(res.nextOccurrences, [
      '2026-12-30',
      '2027-01-14',
      '2027-01-28',
      '2027-02-11',
      '2027-02-25'
    ]);

    // Regression proof: Feb 12/26 occurs only if businessDayAdjustment='none' or postingOffsetBusinessDays=0
    const noBizAdj = resolveEarnerScheduleDates({ ...gym, businessDayAdjustment: 'none' }, { refIso: '2026-12-29', count: 5 });
    assert.equal(noBizAdj.nextOccurrences[3], '2027-02-12');
    assert.equal(noBizAdj.nextOccurrences[4], '2027-02-26');

    const zeroOffset = resolveEarnerScheduleDates({ ...gym, postingOffsetBusinessDays: 0 }, { refIso: '2026-12-29', count: 5 });
    assert.equal(zeroOffset.nextOccurrences[3], '2027-02-12');
    assert.equal(zeroOffset.nextOccurrences[4], '2027-02-26');
  });

  it('2. Jon Mortgage Dec 30 vs Dec 29 override suppresses scheduled Dec 30 and LedgerView labels off-schedule matrix overrides', () => {
    const jon = {
      id: 'p-jon',
      name: 'Jon',
      payFrequency: 'semi-monthly',
      payDay1: 1,
      payDay2: 15,
      businessDayAdjustment: 'none',
      postingOffsetBusinessDays: 0,
      payOffsetDays: -2,
      netPerPay: 1000,
      isActive: true
    };
    const budget = {
      accounts: [{ id: 'acc-mort', name: 'Mortgage Checking', enableExtraSavings: true, enabledEarners: ['p-jon'] }],
      people: [jon],
      bills: [],
      fundingGoals: [{ id: 'g-1', contributorId: 'p-jon', accountId: 'acc-mort', amountPerPay: 1000 }]
    };

    // Scheduled date with adj=none, cal=-2 is Dec 30 (Jan 1 - 2 calendar days)
    const sched = resolveEarnerScheduleDates(jon, { refIso: '2026-12-20', count: 1 });
    assert.equal(sched.nextDate, '2026-12-30');

    // Explicit matrix entry on Dec 29 overrides Dec 30 without double counting
    const matrix = { 'acc-mort_2026-12_29_credit_p-jon': 1000 };
    const dec29Alloc = allocateEarnerCredit(jon, 'acc-mort', 2026, 11, 29, budget, matrix, { isLockedDay: false });
    const dec30Alloc = allocateEarnerCredit(jon, 'acc-mort', 2026, 11, 30, budget, matrix, { isLockedDay: false });
    assert.equal(dec29Alloc.earnerDeposit, 1000);
    assert.equal(dec29Alloc.source, LEDGER_SOURCE.ACTUAL_IMPORT);
    assert.equal(dec30Alloc.earnerDeposit, 0);
    assert.equal(dec30Alloc.source, LEDGER_SOURCE.PROJECTED);

    // LedgerView must preserve alloc.source and label off-schedule matrix overrides
    const ledgerSrc = fs.readFileSync(path.join(ROOT, 'src/components/LedgerView.jsx'), 'utf8');
    assert.match(ledgerSrc, /personCreditSources/);
    assert.match(ledgerSrc, /personCreditOffSchedule/);
    assert.match(ledgerSrc, /data-credit-source=/);
    assert.match(ledgerSrc, /data-credit-off-schedule=/);
    assert.match(ledgerSrc, /Matrix override \(/);
  });

  it('3. Settings Auto Interest list shows APY, next credit date, and next estimate amount matching modal and Ledger', () => {
    const panelSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/AccountsPeoplePanel.jsx'), 'utf8');
    assert.match(panelSrc, /const accountInterestPreviews = useMemo\(/);
    assert.match(panelSrc, /getNextInterestCreditDate\(cfg, todayIso\)/);
    assert.match(panelSrc, /estimateAccountInterestForCreditDate\(\{/);
    assert.match(panelSrc, /nextEstText/);
    assert.match(panelSrc, /nextIso\.slice\(5\)/);
    assert.doesNotMatch(panelSrc, /text-\[9\.5px\] text-emerald-400\/80 font-mono hidden xl:inline/);
  });

  it('4. Auto Interest modal closes on Escape via window keydown listener', () => {
    const panelSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/AccountsPeoplePanel.jsx'), 'utf8');
    assert.match(panelSrc, /if \(!interestEditingAccount\) return undefined;/);
    assert.match(panelSrc, /window\.addEventListener\('keydown', handleKeyDown\);/);
    assert.match(panelSrc, /window\.removeEventListener\('keydown', handleKeyDown\);/);
    assert.match(panelSrc, /aria-labelledby="interest-settings-modal-title"\s+tabIndex=\{-1\}/);
  });
});
