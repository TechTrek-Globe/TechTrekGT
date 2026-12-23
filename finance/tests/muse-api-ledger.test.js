import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockD1 } from './helpers/mockD1.js';
import { buildAccountLedgerRows, buildEntryId, parseEntryId } from '../src/utils/ledgerRows.js';
import { classifyInterestVsOther, isPureInterestDescription } from '../src/utils/interestClassifier.js';
import { handleReconcile, handleAccounts, handleEntryPatch } from '../functions/api/muse/handlers.js';

function mortgageBudget() {
  return {
    accounts: [{ id: 'acc-mortgage', name: 'Mortgage', type: 'loan', startingBalance: 0, enableExtraSavings: false }],
    people: [],
    bills: [],
    transactions: [],
    lineItems: [],
    dailyMatrix: { 'acc-mortgage_2026-12_21_interest_amount': 0.03 }
  };
}

test('Mortgage Dec 2026: Dec 21 interest_cents = 3 and Reg Beg continuity holds', () => {
  const budget = mortgageBudget();
  const rows = buildAccountLedgerRows({
    accountId: 'acc-mortgage',
    fromIso: '2026-12-01',
    toIso: '2026-12-31',
    budget,
    dailyMatrix: budget.dailyMatrix
  });
  assert.equal(rows.length, 31);
  const dec21 = rows.find(r => r.date === '2026-12-21');
  assert.ok(dec21);
  assert.equal(dec21.interest_cents, 3);

  // Next-day Reg Beg must equal prior-day Reg End (beginning balance continuity).
  for (let i = 1; i < rows.length; i++) {
    assert.equal(rows[i].reg_beg_cents, rows[i - 1].reg_end_cents, `reg beg continuity at ${rows[i].date}`);
    assert.equal(rows[i].extra_beg_cents, rows[i - 1].extra_end_cents, `extra beg continuity at ${rows[i].date}`);
  }
});

test('buildEntryId / parseEntryId round-trips deterministically (explicit entry id contract)', () => {
  const id = buildEntryId('acc-mortgage', '2026-12', 21, 'interest_amount');
  assert.equal(id, 'acc-mortgage_2026-12_21_interest_amount');
  assert.deepEqual(parseEntryId(id), { accountId: 'acc-mortgage', monthKey: '2026-12', day: 21, field: 'interest_amount' });
});

test('V11 classifier: pure interest descriptions classify to interest', () => {
  assert.equal(isPureInterestDescription('interest'), true);
  assert.equal(isPureInterestDescription('Interest Earned'), true);
  assert.equal(isPureInterestDescription(' interest credit '), true);
  assert.equal(isPureInterestDescription('interest | other'), false);
  const cls = classifyInterestVsOther({ description: 'Interest', amountCents: 3 });
  assert.equal(cls.isInterest, true);
  assert.equal(cls.interestCents, 3);
  assert.equal(cls.otherCents, 0);
});

test('GET /reconcile with redact_balances=true hides full balances but returns pass + diffs', async () => {
  const budget = mortgageBudget();
  const ctx = {
    budget,
    query: new URLSearchParams('account_id=acc-mortgage&month=2026-12&redact_balances=true')
  };
  const res = await handleReconcile(ctx);
  const body = await res.json();
  assert.equal(body.schema_version, 'V11');
  assert.equal(body.pass, true);
  assert.ok(Array.isArray(body.cent_diffs));
  assert.equal(body.monthly_totals, undefined);
  assert.equal(body.rows, undefined);
});

test('GET /accounts redacts account numbers to last 4', async () => {
  const budget = {
    accounts: [{ id: 'acc-1', name: 'Checking', type: 'checking', accountNumber: '1234567890', isArchived: false }],
    people: [], bills: [], transactions: [], lineItems: [], dailyMatrix: {}
  };
  const res = await handleAccounts({ budget });
  const body = await res.json();
  assert.equal(body.accounts[0].last4, '7890');
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes('1234567890'));
});

test('PATCH /ledger/entries reclassifies Other -> Interest (moves amount, routes to Reg)', async () => {
  const db = createMockD1();
  const ledgerId = 'usr-test';
  const budget = {
    accounts: [{ id: 'acc-1', name: 'Savings', type: 'savings', startingBalance: 0, enableExtraSavings: false }],
    people: [], bills: [], transactions: [], lineItems: [],
    dailyMatrix: {
      'acc-1_2026-12_10_other_amount': 0.5,
      'acc-1_2026-12_10_other_desc': 'Interest'
    }
  };
  const entryId = 'acc-1_2026-12_10_other_amount';
  const req = new Request('https://x/api/ledger/entries/acc-1_2026-12_10_other_amount', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'reclass-1' },
    body: JSON.stringify({ reclassify: 'interest' })
  });
  const ctx = {
    request: req, env: { DB: db }, ledgerId, budget,
    user: { userId: 'usr-test' }, fingerprint: 'fp-1',
    params: { id: entryId }, query: new URLSearchParams(), url: new URL(req.url)
  };
  const res = await handleEntryPatch(ctx);
  const body = await res.json();
  assert.equal(body.schema_version, 'V11');
  assert.equal(body.after.reclassified, true);
  assert.equal(body.after.field, 'interest_amount');
  assert.equal(body.after.amount_cents, 50);

  // The committed dailyMatrix now has interest_amount and no other_amount.
  const row = db._raw.prepare('SELECT num_value FROM finance_daily_matrix WHERE ledger_id = ? AND field_key = ?').get(ledgerId, 'acc-1_2026-12_10_interest_amount');
  assert.equal(Number(row.num_value), 0.5);
  const other = db._raw.prepare('SELECT num_value FROM finance_daily_matrix WHERE ledger_id = ? AND field_key = ?').get(ledgerId, 'acc-1_2026-12_10_other_amount');
  assert.equal(other, undefined);
});
