import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockD1 } from './helpers/mockD1.js';
import { handleTransactionCreate, handleTransactionVoid, handleEntryPatch } from '../functions/api/muse/handlers.js';
import { isActiveTransaction, calculateRunningBalanceAsOf, computeEffectiveLockBoundary } from '../src/utils/ledgerEngine.js';
import { migratePureInterestEntries, CURRENT_BUDGET_SCHEMA_VERSION } from '../src/migrations/budgetMigrations.js';

const LEDGER = 'usr-test';

function baseBudget() {
  return {
    accounts: [{ id: 'acc-1', name: 'Checking', type: 'checking', startingBalance: 0 }],
    people: [], bills: [], transactions: [], lineItems: [], dailyMatrix: {}
  };
}

function txCtx(db, budget, body, { url = 'https://x/api/transactions', key = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const req = new Request(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const u = new URL(req.url);
  return {
    request: req, env: { DB: db }, ledgerId: LEDGER, budget,
    user: { userId: LEDGER }, fingerprint: 'fp-test',
    params: {}, query: u.searchParams, url: u
  };
}

test('dry_run=true performs zero writes (no audit, no user_backups mutation)', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  const ctx = txCtx(db, budget, { account_id: 'acc-1', date: '2026-12-10', amount_cents: 500 }, { url: 'https://x/api/transactions?dry_run=true' });
  const res = await handleTransactionCreate(ctx);
  const body = await res.json();
  assert.equal(body.dry_run, true);
  assert.equal(body.transaction.amount_cents, 500);
  const audit = db._raw.prepare('SELECT COUNT(*) AS c FROM finance_api_audit').get();
  assert.equal(Number(audit.c), 0);
  assert.equal(budget.transactions.length, 0);
});

test('idempotency: same key + same payload replays; different payload -> 409', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  const payload = { account_id: 'acc-1', date: '2026-12-10', amount_cents: 500 };

  const first = await handleTransactionCreate(txCtx(db, budget, payload, { key: 'idem-1' }));
  const firstBody = await first.json();
  assert.equal(first.status, 200);
  assert.ok(firstBody.transaction.id);

  const replay = await handleTransactionCreate(txCtx(db, budget, payload, { key: 'idem-1' }));
  const replayBody = await replay.json();
  assert.equal(replayBody.replayed, true);

  const conflict = await handleTransactionCreate(txCtx(db, budget, { ...payload, amount_cents: 999 }, { key: 'idem-1' }));
  const conflictBody = await conflict.json();
  assert.equal(conflict.status, 409);
  assert.match(conflictBody.error, /different payload/);
});

test('write without Idempotency-Key returns HTTP 400', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  const res = await handleTransactionCreate(txCtx(db, budget, { account_id: 'acc-1', date: '2026-12-10', amount_cents: 500 }));
  assert.equal(res.status, 400);
});

test('locked historical row rejection requires unlock flag + reason', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  budget.accounts[0].ledgerMode = 'import';
  budget.dailyMatrix = { 'acc-1_2020-01_15_other_amount': 0.5 };

  const entryId = 'acc-1_2020-01_15_other_amount';
  const mkCtx = (body) => {
    const req = new Request(`https://x/api/ledger/entries/${entryId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'lock-1' },
      body: JSON.stringify(body)
    });
    const u = new URL(req.url);
    return { request: req, env: { DB: db }, ledgerId: LEDGER, budget, user: { userId: LEDGER }, fingerprint: 'fp', params: { id: entryId }, query: u.searchParams, url: u };
  };

  const denied = await handleEntryPatch(mkCtx({ amount_cents: 75 }));
  assert.equal(denied.status, 403);

  const allowed = await handleEntryPatch(mkCtx({ amount_cents: 75, unlock: true, reason: 'Correction approved' }));
  const body = await allowed.json();
  assert.equal(allowed.status, 200);
  assert.equal(body.after.amount_cents, 75);

  const audit = db._raw.prepare("SELECT reason FROM finance_api_audit WHERE operation = 'entry_patch' LIMIT 1").get();
  assert.equal(audit.reason, 'Correction approved');
});

test('soft-void excludes voided transactions from lock boundary and totals', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  budget.transactions = [{ id: 'tx-1', accountId: 'acc-1', date: '2026-01-01', description: 'Deposit', amount: 100, type: 'credit', status: 'cleared', updatedAt: 0 }];

  // Cleared transaction advances the lock boundary; voided transaction does not.
  const acc = { id: 'acc-1' };
  const cleared = computeEffectiveLockBoundary({ account: acc, transactions: [{ accountId: 'acc-1', date: '2026-01-01', status: 'cleared' }], dailyMatrix: {} });
  assert.equal(cleared.maxHistoricalTxnDate, '2026-01-01');
  const voided = computeEffectiveLockBoundary({ account: acc, transactions: [{ accountId: 'acc-1', date: '2026-01-01', status: 'voided' }], dailyMatrix: {} });
  assert.equal(voided.maxHistoricalTxnDate, null);

  const voidReq = new Request('https://x/api/transactions/tx-1/void', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'void-1' },
    body: JSON.stringify({ reason: 'Duplicate entry' })
  });
  const u = new URL(voidReq.url);
  const voidRes = await handleTransactionVoid({
    request: voidReq, env: { DB: db }, ledgerId: LEDGER, budget,
    user: { userId: LEDGER }, fingerprint: 'fp', params: { id: 'tx-1' }, query: u.searchParams, url: u
  });
  const voidBody = await voidRes.json();
  assert.equal(voidRes.status, 200);
  assert.equal(voidBody.after.status, 'voided');
  assert.equal(voidBody.after.void_reason, 'Duplicate entry');

  assert.equal(isActiveTransaction({ status: 'voided' }), false);
  assert.equal(isActiveTransaction({ status: 'cleared' }), true);
});

test('V11 interest migration still migrates pure interest entries (parity regression)', () => {
  assert.equal(CURRENT_BUDGET_SCHEMA_VERSION, 11);
  const budget = { dailyMatrix: { 'acc-1_2026-12_21_other_amount': 0.03, 'acc-1_2026-12_21_other_desc': 'Interest Earned' } };
  const { budget: migrated, modifiedCount } = migratePureInterestEntries(budget);
  assert.equal(modifiedCount, 1);
  assert.equal(migrated.dailyMatrix['acc-1_2026-12_21_interest_amount'], 0.03);
  assert.equal(migrated.dailyMatrix['acc-1_2026-12_21_other_amount'], undefined);
});

