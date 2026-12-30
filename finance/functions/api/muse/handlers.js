/**
 * Finance OS MUSE API handlers (read + write).
 * All handlers receive a context: { request, env, ledgerId, budget, version, user, fingerprint, params, query, url }.
 */
import { json } from '../../utils/auth.js';
import {
  ensureStructuredFinanceTables,
  buildStructuredWriteStatements,
  readExistingTransactionVersions,
  readStructuredBudget
} from '../../utils/structuredBudgetStore.js';
import { buildAccountLedgerRows, sumMonthlyTotals, parseEntryId, buildEntryId } from '../../../src/utils/ledgerRows.js';
import { classifyInterestVsOther, centsToDollars, dollarsToCents } from '../../../src/utils/interestClassifier.js';
import { round2 } from '../../../src/utils/formatters.js';
import { calculateRunningBalanceAsOf, computeEffectiveLockBoundary, simulateAccountDailySeries, estimateAccountInterestForCreditDate } from '../../../src/utils/ledgerEngine.js';
import {
  resolveAccountInterestConfig,
  getDefaultInterestSettingsForAccount,
  getNextInterestCreditDate,
  describeInterestSchedule
} from '../../../src/utils/interestEngine.js';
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

function accountPublicShape(acc, balanceCents = null, interestPreview = null) {
  const cfg = resolveAccountInterestConfig(acc);
  return {
    id: acc.id,
    name: acc.name,
    type: acc.type,
    institution: acc.institution || acc.institutionLabel || null,
    active: !acc.isArchived,
    sort_order: acc.sortOrder != null ? Number(acc.sortOrder) : 0,
    last4: redactAccountNumber(acc),
    interest_settings: {
      enabled: Boolean(cfg.enabled),
      apy_percent: cfg.apyPercent,
      schedule_type: cfg.scheduleType,
      nominal_day: cfg.nominalDay,
      business_day_adjustment: cfg.businessDayAdjustment,
      balance_basis: cfg.balanceBasis,
      rounding_mode: cfg.roundingMode,
      actual_match_window_days: cfg.actualMatchWindowDays,
      schedule_label: describeInterestSchedule(cfg),
      next_credit_date: interestPreview?.nextCreditDate ?? null,
      next_estimated_cents: interestPreview?.nextEstimatedCents ?? null
    },
    ...(balanceCents != null ? { balance_cents: balanceCents } : {})
  };
}

/**
 * Pure read-side parity helper for unmigrated (< V12) server snapshots only.
 * Applies default interestSettings ONLY when schemaVersion < 12 AND an account
 * lacks an explicit `interestSettings` object. Owner-disabled settings or V12+
 * snapshots are never modified.
 */
export function withV12ReadDefaults(budget) {
  if (!budget || typeof budget !== 'object') return budget;
  if (Number(budget.schemaVersion || 1) >= 12) return budget;
  const rawAccounts = Array.isArray(budget.accounts) ? budget.accounts : [];
  let changed = false;
  const accounts = rawAccounts.map(acc => {
    if (!acc || typeof acc !== 'object') return acc;
    if (acc.interestSettings && typeof acc.interestSettings === 'object') return acc;
    changed = true;
    return {
      ...acc,
      interestSettings: getDefaultInterestSettingsForAccount(acc)
    };
  });
  return changed ? { ...budget, accounts } : budget;
}

function groupTransactionsByAccount(transactions) {
  const map = new Map();
  const list = Array.isArray(transactions) ? transactions : [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t || t.status === 'voided') continue;
    const accId = t.accountId || '__unscoped__';
    let bucket = map.get(accId);
    if (!bucket) {
      bucket = [];
      map.set(accId, bucket);
    }
    bucket.push(t);
  }
  return map;
}

function buildAccountInterestPreview(acc, budget, todayStr, txByAccount = null) {
  const cfg = resolveAccountInterestConfig(acc);
  if (!cfg.enabled || cfg.apyPercent <= 0) {
    return { nextCreditDate: null, nextEstimatedCents: 0 };
  }
  const nextCreditDate = getNextInterestCreditDate(cfg, todayStr);
  if (!nextCreditDate) {
    return { nextCreditDate: null, nextEstimatedCents: 0 };
  }
  const scopedTx = txByAccount ? (txByAccount.get(acc.id) || []) : (budget.transactions || []);
  const est = estimateAccountInterestForCreditDate({
    accountId: acc.id,
    creditIso: nextCreditDate,
    todayStr,
    budget: txByAccount ? { ...budget, transactions: scopedTx } : budget,
    dailyMatrix: budget.dailyMatrix || {}
  });
  return { nextCreditDate, nextEstimatedCents: est.amountCents };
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

function parseReplayPayload(row) {
  if (!row || row.response_json == null) return null;
  try {
    return JSON.parse(row.response_json);
  } catch {
    return null;
  }
}

function isStrictInteger(val) {
  const num = Number(val);
  return val !== null && val !== undefined && val !== '' && typeof val !== 'boolean' && Number.isFinite(num) && Number.isInteger(num);
}

export async function handleDashboard(ctx) {
  const { query } = ctx;
  const budget = withV12ReadDefaults(ctx.budget);
  const monthKey = (query.get('month') || '').trim() || currentMonthKey();
  const rawToday = (query.get('today') || '').trim();
  const today = new Date();
  const todayStr = ISO_RE.test(rawToday)
    ? rawToday
    : `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const txByAccount = groupTransactionsByAccount(budget.transactions);
  const accounts = (budget.accounts || []).map(acc => {
    const cfg = resolveAccountInterestConfig(acc);
    const nextCreditDate = (cfg.enabled && cfg.apyPercent > 0) ? getNextInterestCreditDate(cfg, todayStr) : null;
    const scopedTx = txByAccount.get(acc.id) || [];
    const targetEndIso = (nextCreditDate && nextCreditDate >= todayStr) ? nextCreditDate : todayStr;
    const sampleDates = nextCreditDate ? new Set([todayStr, nextCreditDate]) : new Set([todayStr]);
    const sim = simulateAccountDailySeries({
      targetAccountId: acc.id,
      targetDate: targetEndIso,
      metadataState: budget,
      dailyMatrix: budget.dailyMatrix || {},
      transactions: scopedTx,
      lineItems: budget.lineItems || [],
      todayStr,
      sampleDates
    });
    const todaySample = sim.samplesByIso.get(todayStr);
    const todayTotal = todaySample ? todaySample.total : sim.total;
    let preview = { nextCreditDate: null, nextEstimatedCents: 0 };
    if (nextCreditDate) {
      const creditSample = sim.samplesByIso.get(nextCreditDate);
      const cents = creditSample ? Math.round(round2(creditSample.interestAmount || 0) * 100) : 0;
      preview = { nextCreditDate, nextEstimatedCents: cents };
    }
    return accountPublicShape(acc, dollarsToCents(todayTotal), preview);
  });
  return json({ schema_version: SCHEMA_VERSION, month: monthKey, accounts });
}

export async function handleAccounts(ctx) {
  const budget = withV12ReadDefaults(ctx.budget);
  const rawToday = (ctx.query?.get('today') || '').trim();
  const today = new Date();
  const todayStr = ISO_RE.test(rawToday)
    ? rawToday
    : `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const txByAccount = groupTransactionsByAccount(budget.transactions);
  const accounts = (budget.accounts || []).map(acc => {
    const preview = buildAccountInterestPreview(acc, budget, todayStr, txByAccount);
    return accountPublicShape(acc, null, preview);
  });
  return json({ schema_version: SCHEMA_VERSION, accounts });
}

export async function handleAccountLedger(ctx) {
  const { params, query } = ctx;
  const budget = withV12ReadDefaults(ctx.budget);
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
  if (monthKey && !monthBounds(monthKey)) return errJson('month must be yyyy-mm', 400);
  const lineItemByBill = new Map();
  if (monthKey) {
    for (const li of (budget.lineItems || [])) {
      if (li && li.billId && li.monthKey === monthKey) {
        lineItemByBill.set(li.billId, li);
      }
    }
  }
  const bills = (budget.bills || []).map(b => {
    const base = {
      id: b.id,
      account_id: b.accountId,
      name: b.name,
      amount_cents: dollarsToCents(b.amount),
      period: b.period,
      due_day: b.dueDay,
      is_archived: Boolean(b.isArchived)
    };
    if (monthKey) {
      const li = lineItemByBill.get(b.id);
      base.month = monthKey;
      base.actual_amount_cents = (li && li.actualAmount != null) ? dollarsToCents(li.actualAmount) : null;
      base.is_paid = Boolean(li && li.isPaid);
      base.paid_date = (li && li.paidDate) ? li.paidDate : null;
    }
    return base;
  });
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
  const acc = (budget.accounts || []).find(a => a.id === accountId);
  if (!acc) return errJson('Account not found', 404);
  const bounds = monthBounds(monthKey);
  const rawToday = (query.get('today') || '').trim();
  const todayStr = ISO_RE.test(rawToday) ? rawToday : undefined;
  const rows = buildAccountLedgerRows({
    accountId,
    fromIso: bounds.fromIso,
    toIso: bounds.toIso,
    todayStr,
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
  const rawCursor = (query.get('cursor') || '').trim();
  let cursorRowId = null;
  if (rawCursor) {
    if (!/^\d+$/.test(rawCursor)) return errJson('Invalid cursor', 400);
    cursorRowId = parseInt(rawCursor, 10);
  }
  const fetchLimit = limit + 1;
  const res = await env.DB.prepare(
    `SELECT rowid AS _rowid, id, operation, endpoint, record_ids_json, reason, idempotency_key, result, created_at
     FROM finance_api_audit
     WHERE ledger_id = ? ${cursorRowId !== null ? 'AND rowid < ?' : ''}
     ORDER BY rowid DESC
     LIMIT ?`
  ).bind(ledgerId, ...(cursorRowId !== null ? [cursorRowId] : []), fetchLimit).all().catch(() => ({ results: [] }));
  const rows = res?.results || [];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? String(page[page.length - 1]._rowid) : null;
  const audit = page.map(({ _rowid, ...rest }) => rest);
  return json({ schema_version: SCHEMA_VERSION, audit, next_cursor: nextCursor });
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
 * Atomic CAS commit:
 *   1. Claim `user_backups` via CAS BEFORE mutating relational tables so a stale write
 *      returns 409 SYNC_CONFLICT with zero writes to structured tables or `finance_api_audit`.
 *      - When `expectedVersion > 0`: `UPDATE ... WHERE id = ? AND updated_at_ms = ?`
 *      - When `expectedVersion === 0` (brand-new budget or legacy NULL/0 row):
 *        `INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE updated_at_ms IS NULL OR updated_at_ms = 0`
 *   2. Only after CAS succeeds (`changes > 0`), persist structured tables + append-only audit.
 * Reconciliation is verified IN MEMORY before this is ever called (422 gate upstream).
 */
async function commitBudgetWrite(env, ledgerId, budget, meta = {}, expectedVersion = 0) {
  const now = Date.now();
  const dataStr = JSON.stringify(budget);
  const dataByteLength = new TextEncoder().encode(dataStr).length;
  const expected = Number(expectedVersion || 0);

  const casStmt = expected > 0
    ? env.DB.prepare(
        `UPDATE user_backups
         SET data = ?, data_byte_length = ?, updated_at = datetime('now'), updated_at_ms = ?
         WHERE id = ? AND updated_at_ms = ?`
      ).bind(dataStr, dataByteLength, now, ledgerId, expected)
    : env.DB.prepare(
        `INSERT INTO user_backups (id, data, data_byte_length, updated_at, updated_at_ms)
         VALUES (?, ?, ?, datetime('now'), ?)
         ON CONFLICT(id) DO UPDATE SET
           data = excluded.data,
           data_byte_length = excluded.data_byte_length,
           updated_at = excluded.updated_at,
           updated_at_ms = excluded.updated_at_ms
         WHERE user_backups.updated_at_ms IS NULL OR user_backups.updated_at_ms = 0`
      ).bind(ledgerId, dataStr, dataByteLength, now);

  const casRes = await casStmt.run();
  const casChanges = casRes?.meta?.changes ?? casRes?.changes ?? 0;
  if (casChanges === 0) {
    return { conflict: true, version: null };
  }

  await ensureStructuredFinanceTables(env.DB);
  const existingTxMap = await readExistingTransactionVersions(env.DB, ledgerId);
  const stmts = buildStructuredWriteStatements(env.DB, ledgerId, budget, dataByteLength, now, { existingTxMap });
  stmts.push(buildAuditStatement(env.DB, meta));
  const BATCH_CHUNK_SIZE = 100;
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK_SIZE) {
    await env.DB.batch(stmts.slice(i, i + BATCH_CHUNK_SIZE));
  }
  return { conflict: false, version: now };
}

function conflictResponse() {
  return errJson('Cloud data has changed since your last sync.', 409, { code: 'SYNC_CONFLICT', conflict: true });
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
  if (!isStrictInteger(body.amount_cents)) return errJson('amount_cents must be an integer', 400);
  const amountCents = Number(body.amount_cents);

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);

  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'transaction_create', idempotencyKey, payloadHash);
    if (replay.status === 'replay') {
      return json({ schema_version: SCHEMA_VERSION, replayed: true, transaction: parseReplayPayload(replay.row) });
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

  const commit = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_create',
    endpoint: 'POST /api/transactions', record_ids: [txId], idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: null, after_json: responseTx, response_json: responseTx, result: 'applied'
  }, ctx.version);
  if (commit.conflict) return conflictResponse();

  return json({ schema_version: SCHEMA_VERSION, transaction: responseTx, version: commit.version });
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
    if (!Number.isFinite(expected)) return errJson('expected_updated_at must be a finite number', 400);
    if (Number(tx.updatedAt || 0) !== expected) return errJson('Transaction was modified; expected_updated_at is stale', 409);
  }

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);
  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'transaction_patch', idempotencyKey, payloadHash);
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true, after: parseReplayPayload(replay.row) });
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const beforeJson = publicTransaction(tx);
  const next = cloneBudget(budget);
  const target = next.transactions.find(t => t.id === id);

  for (const key of TX_PATCHABLE) {
    if (body[key] === undefined) continue;
    if (key === 'account_id') {
      if (typeof body.account_id !== 'string' || !body.account_id.trim()) return errJson('account_id must be a non-empty string', 400);
      const nextAccId = body.account_id.trim();
      const targetAcc = (budget.accounts || []).find(a => a.id === nextAccId);
      if (!targetAcc) return errJson('Account not found', 404);
      target.accountId = nextAccId;
    }
    else if (key === 'date') { if (!ISO_RE.test(String(body.date))) return errJson('date must be yyyy-mm-dd', 400); target.date = String(body.date); }
    else if (key === 'description') target.description = String(body.description);
    else if (key === 'amount_cents') {
      if (!isStrictInteger(body.amount_cents)) return errJson('amount_cents must be an integer', 400);
      target.amount = centsToDollars(Number(body.amount_cents));
    }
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

  const commit = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_patch',
    endpoint: 'PATCH /api/transactions/:id', record_ids: [id], idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: afterJson, response_json: afterJson, result: 'applied'
  }, ctx.version);
  if (commit.conflict) return conflictResponse();

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: afterJson, version: commit.version });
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
    if (!Number.isFinite(expected)) return errJson('expected_updated_at must be a finite number', 400);
    if (Number(tx.updatedAt || 0) !== expected) return errJson('Transaction was modified; expected_updated_at is stale', 409);
  }

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!idempotencyKey) return errJson('Idempotency-Key is required', 400);
  const replay = await findIdempotentAudit(env, ledgerId, 'transaction_void', idempotencyKey, payloadHash);
  if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true, after: parseReplayPayload(replay.row) });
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
  const commit = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'transaction_void',
    endpoint: 'POST /api/transactions/:id/void', record_ids: [id], reason, idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: afterJson, response_json: afterJson, result: 'applied'
  }, ctx.version);
  if (commit.conflict) return conflictResponse();

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: afterJson, version: commit.version });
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
  if (!isStrictInteger(body.amount_cents)) return errJson('amount_cents must be an integer', 400);
  const amountCents = Number(body.amount_cents);

  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
  if (isLockedHistorical(budget, accountId, date)) {
    const unlock = Boolean(body.unlock);
    if (!unlock || !reason) return errJson('Entry is on a locked historical row', 403);
  }

  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const cls = classifyInterestVsOther({ description, amountCents });
  const field = cls.isInterest ? 'interest_amount' : (amountCents >= 0 ? 'other_credit_amount' : 'other_amount');

  const idempotencyKey = extractIdempotencyKey(request, body);
  const payloadHash = await hashPayload(body);
  if (!dryRun && !idempotencyKey) return errJson('Idempotency-Key is required', 400);
  if (!dryRun && idempotencyKey) {
    const replay = await findIdempotentAudit(env, ledgerId, 'entry_create', idempotencyKey, payloadHash);
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true, entry: parseReplayPayload(replay.row) });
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
  if (description && field !== 'interest_amount') {
    const descField = field === 'other_credit_amount' ? 'other_credit_desc' : 'other_desc';
    next.dailyMatrix[buildEntryId(accountId, monthKey, d, descField)] = description;
  }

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

  const commit = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'entry_create',
    endpoint: 'POST /api/accounts/:id/ledger/entries', record_ids: [entryId], reason, idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: null, after_json: responseEntry, response_json: responseEntry, result: 'applied'
  }, ctx.version);
  if (commit.conflict) return conflictResponse();

  return json({ schema_version: SCHEMA_VERSION, entry: responseEntry, version: commit.version });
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
    if (replay.status === 'replay') return json({ schema_version: SCHEMA_VERSION, replayed: true, after: parseReplayPayload(replay.row) });
    if (replay.status === 'mismatch') return errJson('Idempotency-Key reuse with different payload', 409);
  }

  const next = cloneBudget(budget);
  next.dailyMatrix = next.dailyMatrix || {};
  const srcKey = buildEntryId(accountId, monthKey, day, field);
  const beforeCents = next.dailyMatrix[srcKey] != null ? dollarsToCents(next.dailyMatrix[srcKey]) : 0;

  const reclassify = typeof body.reclassify === 'string' ? body.reclassify : null;
  if (body.amount_cents != null && !isStrictInteger(body.amount_cents)) {
    return errJson('amount_cents must be an integer', 400);
  }
  const amountCents = body.amount_cents != null ? Number(body.amount_cents) : beforeCents;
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
    if (body.description != null && field !== 'interest_amount') {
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
  const commit = await commitBudgetWrite(env, ledgerId, next, {
    ledger_id: ledgerId, user_id: user.userId, api_key_id: fingerprint, operation: 'entry_patch',
    endpoint: 'PATCH /api/ledger/entries/:id', record_ids: [entryId], reason, idempotency_key: idempotencyKey,
    payload_hash: payloadHash, before_json: beforeJson, after_json: responseEntry, response_json: responseEntry, result: 'applied'
  }, ctx.version);
  if (commit.conflict) return conflictResponse();

  return json({ schema_version: SCHEMA_VERSION, before: beforeJson, after: responseEntry, version: commit.version });
}







