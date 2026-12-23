/**
 * Finance OS MUSE API handlers (read + write).
 * All handlers receive a context: { request, env, ledgerId, budget, version, user, fingerprint, params, query, url }.
 */
import { json, fail } from '../../utils/auth.js';
import { resolveLedgerAccess, canEdit, canRead } from '../../utils/ledgerAccess.js';
import {
  ensureStructuredFinanceTables,
  buildStructuredWriteStatements,
  readStructuredBudget
} from '../../utils/structuredBudgetStore.js';
import { buildAccountLedgerRows, sumMonthlyTotals, parseEntryId, buildEntryId } from '../../../src/utils/ledgerRows.js';
import { classifyInterestVsOther, centsToDollars, dollarsToCents, isPureInterestDescription } from '../../../src/utils/interestClassifier.js';
import { round2 } from '../../../src/utils/formatters.js';
import { calculateRunningBalanceAsOf, computeEffectiveLockBoundary } from '../../../src/utils/ledgerEngine.js';
import { buildAuditStatement, findIdempotentAudit, hashPayload, extractIdempotencyKey } from './audit.js';

const SCHEMA_VERSION = 'V11';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function errJson(message, status = 400, extra = {}) {
  return json({ error: message, ...extra }, status);
}

function isoFromParts(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function monthBounds(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(monthKey || '')) return null;
  const [y, m] = monthKey.split('-').map(Number);
  const days = new Date(y, m, 0).getDate();
  return { fromIso: isoFromParts(y, m - 1, 1), toIso: isoFromParts(y, m - 1, days), year: y, month: m };
}

function redactAccountNumber(acc) {
  const raw = acc?.accountNumber || acc?.account_number || acc?.last4 || '';
  const str = String(raw || '');
  if (!str) return null;
  return str.slice(-4);
}

function accountPublicShape(acc, balanceCents = null) {
  return {
    id: acc.id,
    name: acc.name,
    type: acc.type,
    institution: acc.institution || acc.institutionLabel || null,
    active: !acc.isArchived,
    sort_order: acc.sortOrder != null ? Number(acc.sortOrder) : 0,
    last4: redactAccountNumber(acc),
    ...(balanceCents != null ? { balance_cents: balanceCents } : {})
  };
}

/** Loads the owner ledger budget from structured tables (JSON blob fallback). */
export async function loadBudget(env, ledgerId) {
  const row = await env.DB.prepare('SELECT data, updated_at_ms FROM user_backups WHERE id = ?').bind(ledgerId).first();
  if (!row || row.data == null) return { budget: null, version: 0, notFound: true };
  const version = row.updated_at_ms != null ? Number(row.updated_at_ms) : 0;
  const structured = await readStructuredBudget(env.DB, ledgerId, row.data);
  if (structured.ok && structured.budget) return { budget: structured.budget, version };
  try {
    const parsed = JSON.parse(row.data);
    return { budget: parsed && parsed.budget !== undefined ? parsed.budget : parsed, version };
  } catch {
    return { budget: null, version, notFound: true };
  }
}

function reconcileRows(rows) {
  const diffs = [];
  let pass = true;
  for (const r of rows) {
    if (!r.reg_plus_extra_equals_total_end) {
      pass = false;
      diffs.push({ date: r.date, check: 'row_math', cent_diff: r.cent_diff });
    }
  }
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    if (prev.reg_end_cents !== cur.reg_beg_cents || prev.extra_end_cents !== cur.extra_beg_cents) {
      pass = false;
      diffs.push({
        date: cur.date,
        check: 'beg_continuity',
        expected_reg_beg: prev.reg_end_cents,
        actual_reg_beg: cur.reg_beg_cents,
        expected_extra_beg: prev.extra_end_cents,
        actual_extra_beg: cur.extra_beg_cents
      });
    }
  }
  for (const r of rows) {
    if (r.is_locked_historical && r.cent_diff !== 0) {
      pass = false;
      diffs.push({ date: r.date, check: 'locked_row', cent_diff: r.cent_diff });
    }
  }
  return { pass, diffs };
}

export async function handleDashboard(ctx) {
  const { budget, query } = ctx;
  const monthKey = (query.get('month') || '').trim() || currentMonthKey();
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const accounts = (budget.accounts || []).map(acc => {
    const bal = calculateRunningBalanceAsOf({
      targetAccountId: acc.id,
      targetDate: todayStr,
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix || {},
      transactions: budget.transactions || [],
      lineItems: budget.lineItems || [],
      detailed: true,
      todayStr
    });
    return accountPublicShape(acc, dollarsToCents(bal.total));
  });
  return json({ schema_version: SCHEMA_VERSION, month: monthKey, accounts });
}

export async function handleAccounts(ctx) {
  const { budget } = ctx;
  const accounts = (budget.accounts || []).map(acc => accountPublicShape(acc));
  return json({ schema_version: SCHEMA_VERSION, accounts });
}

export async function handleAccountLedger(ctx) {
  const { budget, params, query } = ctx;
  const accountId = decodeURIComponent(params.id);
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return errJson('Account not found', 404);
  const monthKey = (query.get('month') || '').trim();
  const bounds = monthBounds(monthKey);
  if (!bounds) return errJson('month must be yyyy-mm', 400);
  const todayStr = (query.get('today') || '').trim() || undefined;
  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.fromIso,
    toIso: bounds.toIso,
    todayStr,
    budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  return json({
    schema_version: SCHEMA_VERSION,
    account_id: accountId,
    month: monthKey,
    monthly_totals: sumMonthlyTotals(rows),
    rows
  });
}

export async function handleTransactionsList(ctx) {
  const { budget, query } = ctx;
  const accountId = (query.get('account_id') || '').trim();
  const from = (query.get('from') || '').trim();
  const to = (query.get('to') || '').trim();
  const order = (query.get('order') || 'newest_first').trim();
  const limit = Math.min(200, Math.max(1, parseInt(query.get('limit') || '50', 10) || 50));

  let txs = (budget.transactions || []).slice();
  if (accountId) txs = txs.filter(t => t.accountId === accountId);
  if (from && ISO_RE.test(from)) txs = txs.filter(t => t.date >= from);
  if (to && ISO_RE.test(to)) txs = txs.filter(t => t.date <= to);
  txs.sort((a, b) => {
    const cmp = a.date === b.date ? 0 : (a.date < b.date ? -1 : 1);
    return order === 'newest_first' ? -cmp : cmp;
  });

  const cursor = (query.get('cursor') || '').trim();
  let start = 0;
  if (cursor) {
    const idx = txs.findIndex(t => t.id === cursor);
    start = idx >= 0 ? idx + 1 : 0;
  }
  const page = txs.slice(start, start + limit);
  const nextCursor = start + limit < txs.length ? txs[start + limit - 1].id : null;
  return json({
    schema_version: SCHEMA_VERSION,
    transactions: page.map(publicTransaction),
    next_cursor: nextCursor
  });
}

function publicTransaction(tx) {
  return {
    id: tx.id,
    account_id: tx.accountId,
    date: tx.date,
    description: tx.description,
    amount_cents: dollarsToCents(tx.amount),
    type: tx.type,
    category: tx.category,
    status: tx.status,
    person_id: tx.personId || null,
    bill_id: tx.billId || null,
    is_other: Boolean(tx.isOther),
    notes: tx.notes || null,
    void_reason: tx.void_reason || tx.voidReason || null,
    updated_at: tx.updatedAt != null ? Number(tx.updatedAt) : 0
  };
}

export async function handleTransactionGet(ctx) {
  const { budget, params } = ctx;
  const id = decodeURIComponent(params.id);
  const tx = (budget.transactions || []).find(t => t.id === id);
  if (!tx) return errJson('Transaction not found', 404);
  return json({ schema_version: SCHEMA_VERSION, transaction: publicTransaction(tx) });
}

export async function handleBills(ctx) {
  const { budget, query } = ctx;
  const monthKey = (query.get('month') || '').trim();
  const bills = (budget.bills || []).map(b => ({
    id: b.id,
    account_id: b.accountId,
    name: b.name,
    amount_cents: dollarsToCents(b.amount),
    period: b.period,
    due_day: b.dueDay,
    is_archived: Boolean(b.isArchived),
    ...(monthKey ? { month: monthKey } : {})
  }));
  return json({ schema_version: SCHEMA_VERSION, bills });
}

export async function handleLoanAmortization(ctx) {
  const { budget, params } = ctx;
  const id = decodeURIComponent(params.id);
  const loan = (budget.loans || []).find(l => l.id === id);
  if (!loan) return errJson('Loan not found', 404);
  return json({ schema_version: SCHEMA_VERSION, loan_id: id, schedule: buildAmortizationSchedule(loan) });
}

export async function handleReconcile(ctx) {
  const { budget, query } = ctx;
  const accountId = (query.get('account_id') || '').trim();
  const monthKey = (query.get('month') || '').trim();
  const redact = query.get('redact_balances') === 'true';
  if (!accountId || !monthBounds(monthKey)) return errJson('account_id and month=yyyy-mm are required', 400);
  const bounds = monthBounds(monthKey);
  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.fromIso,
    toIso: bounds.toIso,
    budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  const { pass, diffs } = reconcileRows(rows);
  const body = { schema_version: SCHEMA_VERSION, account_id: accountId, month: monthKey, pass, cent_diffs: diffs };
  if (!redact) {
    body.monthly_totals = sumMonthlyTotals(rows);
    body.rows = rows;
  }
  return json(body);
}

export async function handleAuditList(ctx) {
  const { env, ledgerId, query } = ctx;
  const limit = Math.min(200, Math.max(1, parseInt(query.get('limit') || '50', 10) || 50));
  const cursor = (query.get('cursor') || '').trim();
  const res = await env.DB.prepare(
    `SELECT id, operation, endpoint, record_ids_json, reason, idempotency_key, result, created_at
     FROM finance_api_audit
     WHERE ledger_id = ? ${cursor ? 'AND id < ?' : ''}
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`
  ).bind(ledgerId, ...(cursor ? [cursor] : []), limit).all().catch(() => ({ results: [] }));
  return json({ schema_version: SCHEMA_VERSION, audit: res?.results || [], next_cursor: null });
}

function currentMonthKey() {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
}

function buildAmortizationSchedule(loan) {
  const principal = Number(loan.principal) || 0;
  const annualRate = Number(loan.annualInterestRate) || 0;
  const termMonths = Number(loan.termMonths) || 0;
  const monthlyPayment = Number(loan.monthlyPayment) || 0;
  const extraPayment = Number(loan.extraPayment) || 0;
  const monthlyRate = annualRate / 12 / 100;
  const schedule = [];
  let balance = principal;
  const periods = Math.min(termMonths || 360, 600);
  for (let i = 1; i <= periods; i++) {
    if (balance <= 0) break;
    const interest = round2(balance * monthlyRate);
    let principalPart = round2(monthlyPayment - interest);
    if (principalPart < 0) principalPart = 0;
    if (principalPart > balance) principalPart = balance;
    balance = round2(balance - principalPart - round2(extraPayment));
    if (balance < 0) balance = 0;
    schedule.push({
      period: i,
      payment_cents: dollarsToCents(round2(monthlyPayment + extraPayment)),
      interest_cents: dollarsToCents(interest),
      principal_cents: dollarsToCents(principalPart),
      balance_cents: dollarsToCents(balance)
    });
  }
  return schedule;
}

async function parseBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function cloneBudget(budget) {
  return JSON.parse(JSON.stringify(budget));
}

function monthKeyOf(date) {
  return date.slice(0, 7);
}

async function reconcileAfterMutation(ctx, accountId, date, budget) {
  const mk = monthKeyOf(date);
  const bounds = monthBounds(mk);
  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.fromIso,
    toIso: bounds.toIso,
    budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  const { pass, diffs } = reconcileRows(rows);
  return { pass, diffs, rows };
}

/**
 * Atomic commit: structured tables + user_backups (advancing updated_at_ms, JSON in sync) + audit.
 * Reconciliation is verified IN MEMORY before this is ever called (422 gate upstream).
 */
async function commitBudgetWrite(env, ledgerId, budget, meta = {}) {
  const now = Date.now();
  const dataStr = JSON.stringify(budget);
  const dataByteLength = new TextEncoder().encode(dataStr).length;
  await ensureStructuredFinanceTables(env.DB);
  const stmts = buildStructuredWriteStatements(env.DB, ledgerId, budget, dataByteLength, now);
  stmts.push(env.DB.prepare(
    `INSERT INTO user_backups (id, data, data_byte_length, updated_at, updated_at_ms)
     VALUES (?, ?, ?, datetime('now'), ?)
     ON CONFLICT(id) DO UPDATE SET
       data = excluded.data,
       data_byte_length = excluded.data_byte_length,
       updated_at = excluded.updated_at,
       updated_at_ms = excluded.updated_at_ms`
  ).bind(ledgerId, dataStr, dataByteLength, now));
  stmts.push(buildAuditStatement(env.DB, meta));
  await env.DB.batch(stmts);
  return now;
}

export async function handleTransactionCreate(ctx) {
  const { request, env, ledgerId, budget, user, fingerprint } = ctx;
  const body = await parseBody(request);
  if (!body) return errJson('Invalid or missing request body', 400);
  const dryRun = ctx.url.searchParams.get('dry_run') === 'true';

  const accountId = typeof body.account_id === 'string' ? body.account_id : null;
  const date = typeof body.date === 'string' ? body.date : null;
  if (!accountId || !date || !ISO_RE.test(date)) return errJson('account_id and valid date are required', 400);
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return errJson('Account not found', 404);
  const amountCents = Math.round(Number(body.amount_cents));
  if (!Number.isFinite(Number(body.amount_cents)) || !Number.isInteger(amountCents)) return errJson('amount_cents must be an integer', 400);

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);

  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'transaction_create', idempotencyKey, payloadHash);
    if (replay.status === 'replay') {
      let tx = null;
      try { tx = JSON.parse(replay.row.response_json || '{}'); } catch {}
      return json({ schema_version: SCHEMA_VERSION, replayed: true, transaction: tx });
    }
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const txId = `tx_${crypto.randomUUID()}`;
  const tx = {
    id: txId,
    accountId,
    date,
    description: typeof body.description === 'string' ? body.description : '',
    amount: centsToDollars(amountCents),
    type: typeof body.type === 'string' ? body.type : 'expense',
    category: typeof body.category === 'string' ? body.category : 'Uncategorized',
    status: typeof body.status === 'string' ? body.status : 'cleared',
    billId: typeof body.bill_id === 'string' ? body.bill_id : null,
    personId: typeof body.person_id === 'string' ? body.person_id : null,
    isOther: Boolean(body.is_other),
    notes: typeof body.notes === 'string' ? body.notes : '',
    updatedAt: Date.now()
  };

  const next = cloneBudget(budget);
  next.transactions = (next.transactions || []).concat(tx);

  const rec = await reconcileAfterMutation(ctx, accountId, date, next);
  if (!rec.pass) return errJson('Reconciliation failed', 422, { cent_diffs: rec.diffs });

  const responseTx = publicTransaction(tx);
  if (dryRun) return json({ schema_version: SCHEMA_VERSION, dry_run: true, transaction: responseTx, reconciliation: { pass: true } });

  const now = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_create',
    endpoint: 'POST /api/transactions', record_ids: [txId], idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: null, after_json: responseTx, response_json: responseTx, result: 'applied'
  });

  return json({ schema_version: SCHEMA_VERSION, transaction: responseTx, version: now });
}

const TX_PATCHABLE = ['account_id', 'date', 'description', 'amount_cents', 'type', 'category', 'status', 'person_id', 'bill_id', 'is_other', 'notes'];

export async function handleTransactionPatch(ctx) {
  const { request, env, ledgerId, budget, user, fingerprint, params } = ctx;
  const body = await parseBody(request);
  if (!body) return errJson('Invalid or missing request body', 400);
  const dryRun = ctx.url.searchParams.get('dry_run') === 'true';
  const id = decodeURIComponent(params.id);

  const tx = (budget.transactions || []).find(t => t.id === id);
  if (!tx) return errJson('Transaction not found', 404);

  if (body.expected_updated_at != null) {
    const expected = Number(body.expected_updated_at);
    if (Number(tx.updatedAt || 0) !== expected) return errJson('Transaction was modified; expected_updated_at is stale', 409);
  }

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);
  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'transaction_patch', idempotencyKey, payloadHash);
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true });
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const beforeJson = publicTransaction(tx);
  const next = cloneBudget(budget);
  const target = next.transactions.find(t => t.id === id);

  for (const key of TX_PATCHABLE) {
    if (body[key] === undefined) continue;
    if (key === 'account_id') target.accountId = String(body.account_id);
    else if (key === 'date') { if (!ISO_RE.test(String(body.date))) return errJson('date must be yyyy-mm-dd', 400); target.date = String(body.date); }
    else if (key === 'description') target.description = String(body.description);
    else if (key === 'amount_cents') target.amount = centsToDollars(Math.round(Number(body.amount_cents)));
    else if (key === 'type') target.type = String(body.type);
    else if (key === 'category') target.category = String(body.category);
    else if (key === 'status') target.status = String(body.status);
    else if (key === 'person_id') target.personId = body.person_id ? String(body.person_id) : null;
    else if (key === 'bill_id') target.billId = body.bill_id ? String(body.bill_id) : null;
    else if (key === 'is_other') target.isOther = Boolean(body.is_other);
    else if (key === 'notes') target.notes = String(body.notes);
  }
  target.updatedAt = Date.now();

  const rec = await reconcileAfterMutation(ctx, target.accountId, target.date, next);
  if (!rec.pass) return errJson('Reconciliation failed', 422, { cent_diffs: rec.diffs });

  const afterJson = publicTransaction(target);
  if (dryRun) return json({ schema_version: SCHEMA_VERSION, dry_run: true, before: beforeJson, after: afterJson, reconciliation: { pass: true } });

  const now = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_patch',
    endpoint: 'PATCH /api/transactions/:id', record_ids: [id], idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: afterJson, response_json: afterJson, result: 'applied'
  });

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: afterJson, version: now });
}

export async function handleTransactionVoid(ctx) {
  const { request, env, ledgerId, budget, user, fingerprint, params } = ctx;
  const body = await parseBody(request);
  if (!body) return errJson('Invalid or missing request body', 400);
  const id = decodeURIComponent(params.id);
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
  if (!reason) return errJson('reason is required to void a transaction', 400);

  const tx = (budget.transactions || []).find(t => t.id === id);
  if (!tx) return errJson('Transaction not found', 404);
  if (tx.status === 'voided') return errJson('Transaction is already voided', 409);

  if (body.expected_updated_at != null) {
    const expected = Number(body.expected_updated_at);
    if (Number(tx.updatedAt || 0) !== expected) return errJson('Transaction was modified; expected_updated_at is stale', 409);
  }

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!idempotencyKey) return errJson('Idempotency-Key is required', 400);
  const replay = await findIdempotentAudit(env, ledgerId, 'transaction_void', idempotencyKey, payloadHash);
  if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true });
  if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);

  const beforeJson = publicTransaction(tx);
  const next = cloneBudget(budget);
  const target = next.transactions.find(t => t.id === id);
  target.status = 'voided';
  target.void_reason = reason;
  target.updatedAt = Date.now();

  const rec = await reconcileAfterMutation(ctx, target.accountId, target.date, next);
  if (!rec.pass) return errJson('Reconciliation failed', 422, { cent_diffs: rec.diffs });

  const afterJson = publicTransaction(target);
  const now = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_void',
    endpoint: 'POST /api/transactions/:id/void', record_ids: [id], reason, idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: afterJson, response_json: afterJson, result: 'applied'
  });

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: afterJson, version: now });
}

function isLockedHistorical(budget, accountId, isoDate) {
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return false;
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const lock = computeEffectiveLockBoundary({
    account: acc,
    transactions: budget.transactions || [],
    dailyMatrix: budget.dailyMatrix || {},
    todayStr
  });
  return Boolean(lock.isImportMode && lock.effectiveLockEnd && isoDate <= lock.effectiveLockEnd);
}

function entryImpact(ctx, accountId, monthKey, budget) {
  const bounds = monthBounds(monthKey);
  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.fromIso,
    toIso: bounds.toIso,
    budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  const nextRows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.toIso,
    toIso: nextDayIso(bounds.toIso),
    budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  return {
    resulting_rows: rows,
    next_day_impact: nextRows[0] || null,
    monthly_totals: sumMonthlyTotals(rows)
  };
}

function nextDayIso(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export async function handleEntryCreate(ctx) {
  const { request, env, ledgerId, budget, user, fingerprint, params } = ctx;
  const body = await parseBody(request);
  if (!body) return errJson('Invalid or missing request body', 400);
  const dryRun = ctx.url.searchParams.get('dry_run') === 'true';

  const accountId = decodeURIComponent(params.id);
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return errJson('Account not found', 404);

  const date = typeof body.date === 'string' ? body.date : null;
  if (!date || !ISO_RE.test(date)) return errJson('date must be yyyy-mm-dd', 400);
  const amountCents = Math.round(Number(body.amount_cents));
  if (!Number.isFinite(Number(body.amount_cents)) || !Number.isInteger(amountCents)) return errJson('amount_cents must be an integer', 400);

  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const cls = classifyInterestVsOther({ description, amountCents });
  const field = cls.isInterest ? 'interest_amount' : (amountCents >= 0 ? 'other_credit_amount' : 'other_amount');

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);
  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'entry_create', idempotencyKey, payloadHash);
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true });
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const [y, m, d] = date.split('-').map(Number);
  const monthKey = `${y}-${String(m).padStart(2, '0')}`;
  const entryId = buildEntryId(accountId, monthKey, d, field);

  const next = cloneBudget(budget);
  next.dailyMatrix = next.dailyMatrix || {};
  const existing = next.dailyMatrix[entryId];
  const existingCents = existing != null ? dollarsToCents(existing) : 0;
  next.dailyMatrix[entryId] = centsToDollars(cls.isInterest ? (cls.interestCents + existingCents) : (cls.otherCents + existingCents));
  if (description) next.dailyMatrix[buildEntryId(accountId, monthKey, d, field === 'interest_amount' ? 'other_desc' : (field === 'other_credit_amount' ? 'other_credit_desc' : 'other_desc'))] = description;

  const rec = await reconcileAfterMutation(ctx, accountId, date, next);
  if (!rec.pass) return errJson('Reconciliation failed', 422, { cent_diffs: rec.diffs });

  const impact = entryImpact(ctx, accountId, monthKey, next);
  const responseEntry = {
    entry_id: entryId,
    account_id: accountId,
    date,
    field,
    amount_cents: dollarsToCents(next.dailyMatrix[entryId]),
    description: description || null,
    classified: cls.isInterest ? 'interest' : 'other'
  };

  if (dryRun) return json({ schema_version: SCHEMA_VERSION, dry_run: true, entry: responseEntry, ...impact, reconciliation: { pass: true } });

  const now = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'entry_create',
    endpoint: 'POST /api/accounts/:id/ledger/entries', record_ids: [entryId], idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: null, after_json: responseEntry, response_json: responseEntry, result: 'applied'
  });

  return json({ schema_version: SCHEMA_VERSION, entry: responseEntry, version: now });
}

export async function handleEntryPatch(ctx) {
  const { request, env, ledgerId, budget, user, fingerprint, params } = ctx;
  const body = await parseBody(request);
  if (!body) return errJson('Invalid or missing request body', 400);
  const dryRun = ctx.url.searchParams.get('dry_run') === 'true';

  const entryId = decodeURIComponent(params.id);
  const parsed = parseEntryId(entryId);
  if (!parsed) return errJson('Invalid entry id', 400);
  const { accountId, monthKey, day, field } = parsed;
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return errJson('Account not found', 404);
  const isoDate = `${monthKey}-${String(day).padStart(2, '0')}`;

  if (isLockedHistorical(budget, accountId, isoDate)) {
    const unlock = Boolean(body.unlock);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
    if (!unlock || !reason) return errJson('Entry is on a locked historical row', 403);
  }

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);
  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'entry_patch', idempotencyKey, payloadHash);
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true });
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const next = cloneBudget(budget);
  next.dailyMatrix = next.dailyMatrix || {};
  const srcKey = buildEntryId(accountId, monthKey, day, field);
  const beforeCents = next.dailyMatrix[srcKey] != null ? dollarsToCents(next.dailyMatrix[srcKey]) : 0;

  const reclassify = typeof body.reclassify === 'string' ? body.reclassify : null;
  const amountCents = body.amount_cents != null ? Math.round(Number(body.amount_cents)) : beforeCents;
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;

  let responseEntry;
  if (reclassify === 'interest') {
    const interestKey = buildEntryId(accountId, monthKey, day, 'interest_amount');
    const interestExisting = next.dailyMatrix[interestKey] != null ? dollarsToCents(next.dailyMatrix[interestKey]) : 0;
    next.dailyMatrix[interestKey] = centsToDollars(interestExisting + amountCents);
    delete next.dailyMatrix[srcKey];
    if (field === 'other_amount') delete next.dailyMatrix[buildEntryId(accountId, monthKey, day, 'other_desc')];
    if (field === 'other_credit_amount') delete next.dailyMatrix[buildEntryId(accountId, monthKey, day, 'other_credit_desc')];
    responseEntry = {
      entry_id: srcKey,
      account_id: accountId,
      date: isoDate,
      field: 'interest_amount',
      amount_cents: dollarsToCents(next.dailyMatrix[interestKey]),
      reclassified: true
    };
  } else {
    next.dailyMatrix[srcKey] = centsToDollars(amountCents);
    if (body.description != null) {
      const descKey = field === 'other_credit_amount'
        ? buildEntryId(accountId, monthKey, day, 'other_credit_desc')
        : buildEntryId(accountId, monthKey, day, 'other_desc');
      next.dailyMatrix[descKey] = String(body.description);
    }
    responseEntry = {
      entry_id: srcKey,
      account_id: accountId,
      date: isoDate,
      field,
      amount_cents: dollarsToCents(next.dailyMatrix[srcKey]),
      reclassified: false
    };
  }

  const rec = await reconcileAfterMutation(ctx, accountId, isoDate, next);
  if (!rec.pass) return errJson('Reconciliation failed', 422, { cent_diffs: rec.diffs });

  const impact = entryImpact(ctx, accountId, monthKey, next);
  if (dryRun) return json({ schema_version: SCHEMA_VERSION, dry_run: true, entry: responseEntry, ...impact, reconciliation: { pass: true } });

  const beforeJson = { entry_id: entryId, account_id: accountId, date: isoDate, field, amount_cents: beforeCents };
  const now = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'entry_patch',
    endpoint: 'PATCH /api/ledger/entries/:id', record_ids: [entryId], reason, idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: responseEntry, response_json: responseEntry, result: 'applied'
  });

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: responseEntry, version: now });
}







