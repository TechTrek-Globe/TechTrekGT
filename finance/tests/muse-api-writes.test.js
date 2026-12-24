import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockD1 } from './helpers/mockD1.js';
import {
  handleTransactionCreate,
  handleTransactionPatch,
  handleTransactionVoid,
  handleEntryCreate,
  handleEntryPatch,
  handleAuditList
} from '../functions/api/muse/handlers.js';
import {
  readExistingTransactionVersions,
  buildStructuredWriteStatements
} from '../functions/utils/structuredBudgetStore.js';
import { isActiveTransaction, computeEffectiveLockBoundary } from '../src/utils/ledgerEngine.js';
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

test('CAS guardrail: version 0 inserts cleanly; stale version returns 409 SYNC_CONFLICT with zero table writes', async () => {
  const db = createMockD1();
  const budget = baseBudget();

  // Brand-new budget (no user_backups row yet, version === 0) succeeds without false 409
  const firstCtx = txCtx(db, budget, { account_id: 'acc-1', date: '2026-12-10', amount_cents: 100 }, { key: 'cas-1' });
  firstCtx.version = 0;
  const firstRes = await handleTransactionCreate(firstCtx);
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json();
  assert.ok(firstBody.version > 0);

  // Stale version fails with 409 SYNC_CONFLICT and writes ZERO audit / transaction rows
  const staleCtx = txCtx(db, budget, { account_id: 'acc-1', date: '2026-12-11', amount_cents: 200 }, { key: 'cas-stale' });
  staleCtx.version = firstBody.version - 1;
  const staleRes = await handleTransactionCreate(staleCtx);
  assert.equal(staleRes.status, 409);
  const staleBody = await staleRes.json();
  assert.equal(staleBody.code, 'SYNC_CONFLICT');
  const auditCount = db._raw.prepare('SELECT COUNT(*) AS c FROM finance_api_audit').get();
  assert.equal(Number(auditCount.c), 1);

  // Legacy row with updated_at_ms = 0 and ctx.version = 0 updates cleanly without false 409
  db._raw.prepare('UPDATE user_backups SET updated_at_ms = 0 WHERE id = ?').run(LEDGER);
  const legacyCtx = txCtx(db, budget, { account_id: 'acc-1', date: '2026-12-12', amount_cents: 300 }, { key: 'cas-legacy' });
  legacyCtx.version = 0;
  const legacyRes = await handleTransactionCreate(legacyCtx);
  assert.equal(legacyRes.status, 200);
});

test('POST /accounts/:id/ledger/entries enforces locked-row 403 and avoids writing other_desc for interest', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  budget.accounts[0].ledgerMode = 'import';

  const mkCtx = (body, key = 'ec-1') => {
    const req = new Request('https://x/api/accounts/acc-1/ledger/entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body)
    });
    const u = new URL(req.url);
    return { request: req, env: { DB: db }, ledgerId: LEDGER, budget, version: 0, user: { userId: LEDGER }, fingerprint: 'fp', params: { id: 'acc-1' }, query: u.searchParams, url: u };
  };

  // Locked historical date denied without unlock + reason
  const denied = await handleEntryCreate(mkCtx({ date: '2020-01-15', amount_cents: 3, description: 'Interest' }));
  assert.equal(denied.status, 403);

  // Allowed with unlock: true + reason; does NOT write other_desc for interest_amount
  const allowed = await handleEntryCreate(mkCtx({ date: '2020-01-15', amount_cents: 3, description: 'Interest', unlock: true, reason: 'Verified statement' }));
  assert.equal(allowed.status, 200);
  const body = await allowed.json();
  assert.equal(body.entry.field, 'interest_amount');
  assert.equal(body.entry.amount_cents, 3);

  const otherDesc = db._raw.prepare('SELECT str_value FROM finance_daily_matrix WHERE ledger_id = ? AND field_key = ?').get(LEDGER, 'acc-1_2020-01_15_other_desc');
  assert.equal(otherDesc, undefined);
  const auditRow = db._raw.prepare("SELECT reason FROM finance_api_audit WHERE operation = 'entry_create' LIMIT 1").get();
  assert.equal(auditRow.reason, 'Verified statement');

  // Replay returns full stored entry payload
  const replay = await handleEntryCreate(mkCtx({ date: '2020-01-15', amount_cents: 3, description: 'Interest', unlock: true, reason: 'Verified statement' }));
  const replayBody = await replay.json();
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.entry.entry_id, body.entry.entry_id);
  assert.equal(replayBody.entry.amount_cents, 3);
});

test('PATCH /transactions/:id validates account_id and integer amount_cents and replays full payload', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  budget.transactions = [{ id: 'tx-p1', accountId: 'acc-1', date: '2026-12-10', description: 'Coffee', amount: 5, type: 'expense', status: 'cleared', updatedAt: 100 }];

  const mkPatch = (body, key = 'tp-1') => {
    const req = new Request('https://x/api/transactions/tx-p1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body)
    });
    const u = new URL(req.url);
    return { request: req, env: { DB: db }, ledgerId: LEDGER, budget, version: 0, user: { userId: LEDGER }, fingerprint: 'fp', params: { id: 'tx-p1' }, query: u.searchParams, url: u };
  };

  const badAcc = await handleTransactionPatch(mkPatch({ account_id: 'does-not-exist' }));
  assert.equal(badAcc.status, 404);

  const badAmt = await handleTransactionPatch(mkPatch({ amount_cents: 12.5 }));
  assert.equal(badAmt.status, 400);

  const ok = await handleTransactionPatch(mkPatch({ amount_cents: 750 }, 'tp-ok'));
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.after.amount_cents, 750);

  const replay = await handleTransactionPatch(mkPatch({ amount_cents: 750 }, 'tp-ok'));
  const replayBody = await replay.json();
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.after.amount_cents, 750);
});

test('GET /audit paginates with monotonic rowid cursor', async () => {
  const db = createMockD1();
  const budget = baseBudget();
  let version = 0;
  for (let i = 1; i <= 3; i++) {
    const ctx = txCtx(db, budget, { account_id: 'acc-1', date: `2026-12-0${i}`, amount_cents: i * 100 }, { key: `aud-${i}` });
    ctx.version = version;
    const res = await handleTransactionCreate(ctx);
    const body = await res.json();
    version = body.version;
  }

  const page1Res = await handleAuditList({ env: { DB: db }, ledgerId: LEDGER, query: new URLSearchParams('limit=2') });
  const page1 = await page1Res.json();
  assert.equal(page1.audit.length, 2);
  assert.ok(page1.next_cursor);

  const page2Res = await handleAuditList({ env: { DB: db }, ledgerId: LEDGER, query: new URLSearchParams(`limit=2&cursor=${page1.next_cursor}`) });
  const page2 = await page2Res.json();
  assert.equal(page2.audit.length, 1);
  assert.equal(page2.next_cursor, null);
  const seen = new Set(page1.audit.map(a => a.id));
  assert.equal(seen.has(page2.audit[0].id), false);
});

test('readExistingTransactionVersions preserves updated_at_ms across full-snapshot writes', async () => {
  const db = createMockD1();
  db._raw.prepare(
    'INSERT INTO finance_transactions (ledger_id, id, account_id, date, description, amount, type, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(LEDGER, 'tx-keep', 'acc-1', '2026-12-10', 'Keep token', 10, 'expense', 1798000001234);

  const existingTxMap = await readExistingTransactionVersions(db, LEDGER);
  assert.equal(existingTxMap.get('tx-keep'), 1798000001234);

  const stmts = buildStructuredWriteStatements(
    db,
    LEDGER,
    { accounts: [], people: [], bills: [], transactions: [{ id: 'tx-keep', accountId: 'acc-1', date: '2026-12-10', description: 'Keep token', amount: 10, type: 'expense' }], lineItems: [], dailyMatrix: {} },
    120,
    Date.now(),
    { existingTxMap }
  );
  await db.batch(stmts);
  const row = db._raw.prepare('SELECT updated_at_ms FROM finance_transactions WHERE ledger_id = ? AND id = ?').get(LEDGER, 'tx-keep');
  assert.equal(Number(row.updated_at_ms), 1798000001234);
});

