// @ts-nocheck
/**
 * Pure ledger row builder for the Finance OS MUSE API.
 * Reuses the canonical `calculateRunningBalanceAsOf` engine (ledgerEngine.js) so the API
 * beginning/ending balances are 100% cent-exact with the UI (Dashboard + Ledger + spreadsheet).
 *
 * This is dependency-free of xlsx/DOM: imports only ledgerEngine.js + formatters.js + interestClassifier.js.
 */
import { calculateRunningBalanceAsOf, computeEffectiveLockBoundary } from './ledgerEngine.js';
import { round2, parseMoney } from './formatters.js';
import { dollarsToCents } from './interestClassifier.js';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseIso(iso) {
  if (!iso || !ISO_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function localTodayIso() {
  const t = new Date();
  return fmtIso(t);
}

function prevDayIso(iso) {
  const d = parseIso(iso);
  d.setDate(d.getDate() - 1);
  return fmtIso(d);
}

/** Deterministic entry id for a dailyMatrix cell: `${accountId}_${monthKey}_${day}_${field}`. */
export function buildEntryId(accountId, monthKey, day, field) {
  return `${accountId}_${monthKey}_${day}_${field}`;
}

/**
 * Parses a deterministic entry id back into its composite parts.
 * Matches a known field suffix first so underscore-containing fields
 * (`interest_amount`, `other_amount`, `other_credit_amount`) parse unambiguously.
 * accountId may contain underscores (joined back); monthKey is `yyyy-mm`.
 * @returns {{ accountId: string, monthKey: string, day: number, field: string }|null}
 */
export function parseEntryId(entryId) {
  if (typeof entryId !== 'string') return null;
  for (const field of EDITABLE_FIELDS) {
    const suffix = `_${field}`;
    if (!entryId.endsWith(suffix)) continue;
    const prefix = entryId.slice(0, -suffix.length); // `${accountId}_${monthKey}_${day}`
    const parts = prefix.split('_');
    if (parts.length < 3) return null;
    const day = parts.pop();
    const monthKey = parts.pop();
    const accountId = parts.join('_');
    if (!accountId || !MONTH_KEY_RE.test(monthKey)) return null;
    const dayNum = Number(day);
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
    return { accountId, monthKey, day: dayNum, field };
  }
  return null;
}

/** Editable dailyMatrix cell fields for a day, in display order. */
const EDITABLE_FIELDS = ['interest_amount', 'other_amount', 'other_credit_amount'];

/**
 * Builds detailed daily ledger rows for one account over an inclusive date range.
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {string} opts.fromIso - inclusive `yyyy-mm-dd`
 * @param {string} opts.toIso - inclusive `yyyy-mm-dd`
 * @param {string} [opts.todayStr]
 * @param {object} [opts.budget] - { accounts, people, bills, transactions, lineItems }
 * @param {object} [opts.dailyMatrix]
 * @returns {Array<object>}
 */
export function buildAccountLedgerRows({ accountId, fromIso, toIso, todayStr, budget = {}, dailyMatrix = {} } = {}) {
  const accounts = budget.accounts || [];
  const targetAcc = accounts.find(a => a.id === accountId);
  if (!targetAcc) return [];

  const from = parseIso(fromIso);
  const to = parseIso(toIso);
  if (!from || !to) return [];

  const today = (typeof todayStr === 'string' && ISO_RE.test(todayStr)) ? todayStr : localTodayIso();
  const showExtra = targetAcc.enableExtraSavings !== false;
  const transactions = budget.transactions || [];
  const lineItems = budget.lineItems || [];

  const lockBoundary = computeEffectiveLockBoundary({
    account: targetAcc,
    transactions,
    dailyMatrix,
    todayStr: today
  });

  const initial = calculateRunningBalanceAsOf({
    targetAccountId: accountId,
    targetDate: prevDayIso(fmtIso(from)),
    metadataState: budget,
    dailyMatrix,
    transactions,
    lineItems,
    detailed: true,
    todayStr: today
  });

  let prevReg = initial.reg || 0;
  let prevExtra = showExtra ? (initial.extra || 0) : 0;
  let prevTotal = initial.total || 0;

  const rows = [];
  const maxDays = 3700;
  let iterations = 0;
  const cur = new Date(from);

  while (cur <= to && iterations < maxDays) {
    iterations++;
    const y = cur.getFullYear();
    const m = cur.getMonth();
    const d = cur.getDate();
    const iso = fmtIso(cur);
    const mKey = `${y}-${pad(m + 1)}`;

    const endBal = calculateRunningBalanceAsOf({
      targetAccountId: accountId,
      targetDate: iso,
      metadataState: budget,
      dailyMatrix,
      transactions,
      lineItems,
      detailed: true,
      todayStr: today
    });

    const isLocked = Boolean(lockBoundary.isImportMode && lockBoundary.effectiveLockEnd && iso <= lockBoundary.effectiveLockEnd);

    const interestVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'interest_amount')];
    const otherVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_amount')];
    const otherCreditVal = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_credit_amount')];
    const otherDesc = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_desc')] || '';
    const otherCreditDesc = dailyMatrix[buildEntryId(accountId, mKey, d, 'other_credit_desc')] || '';

    const interestCents = dollarsToCents(interestVal);
    const otherCents = dollarsToCents(round2(parseMoney(otherVal, 0) + parseMoney(otherCreditVal, 0)));

    const regEnd = round2(endBal.reg || 0);
    const extraEnd = showExtra ? round2(endBal.extra || 0) : 0;
    const totalEnd = round2(endBal.total || 0);
    const sumEnd = round2(regEnd + extraEnd);
    const centDiff = Math.round((totalEnd - sumEnd) * 100);

    const entries = [];
    for (const field of EDITABLE_FIELDS) {
      const raw = dailyMatrix[buildEntryId(accountId, mKey, d, field)];
      if (raw === undefined || raw === null || raw === '') continue;
      const desc = field === 'other_amount' ? (otherDesc || null)
        : (field === 'other_credit_amount' ? (otherCreditDesc || null) : null);
      entries.push({
        entry_id: buildEntryId(accountId, mKey, d, field),
        account_id: accountId,
        date: iso,
        field,
        amount_cents: dollarsToCents(raw),
        description: desc
      });
    }

    const row = {
      date: iso,
      day: d,
      total_beg_cents: dollarsToCents(prevTotal),
      reg_beg_cents: dollarsToCents(prevReg),
      extra_beg_cents: showExtra ? dollarsToCents(prevExtra) : 0,
      interest_cents: interestCents,
      other_cents: otherCents,
      total_end_cents: dollarsToCents(totalEnd),
      reg_end_cents: dollarsToCents(regEnd),
      extra_end_cents: showExtra ? dollarsToCents(extraEnd) : 0,
      is_locked_historical: isLocked,
      notes: otherDesc || otherCreditDesc ? (otherDesc && otherCreditDesc ? `${otherDesc} | ${otherCreditDesc}` : (otherDesc || otherCreditDesc)) : null,
      reg_plus_extra_equals_total_end: centDiff === 0,
      cent_diff: centDiff
    };
    if (entries.length > 0) row.entries = entries;

    rows.push(row);

    prevReg = regEnd;
    prevExtra = extraEnd;
    prevTotal = totalEnd;

    cur.setDate(cur.getDate() + 1);
  }

  return rows;
}

/**
 * Computes column sums across the rows of a single month for `monthly_totals`.
 * @param {Array<object>} rows
 * @returns {object} integer-cent totals keyed by column.
 */
export function sumMonthlyTotals(rows) {
  const totals = {
    total_beg_cents: 0,
    reg_beg_cents: 0,
    extra_beg_cents: 0,
    interest_cents: 0,
    other_cents: 0,
    total_end_cents: 0,
    reg_end_cents: 0,
    extra_end_cents: 0
  };
  for (const r of rows) {
    for (const k of Object.keys(totals)) {
      totals[k] += Number(r[k]) || 0;
    }
  }
  return totals;
}

