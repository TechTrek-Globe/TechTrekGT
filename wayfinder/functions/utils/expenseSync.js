// Shared idempotent Expense Ledger synchronization helpers for Wayfinder imports.
// Used by both import-jobs.js (manual document approval) and email-worker.js (inbound email).
// Uses positional ? D1 bindings only and preserves settled/partial-settlement split integrity.

import { generateId } from './id.js';
import { computeUsdConversion, normalizeCurrency, ALLOWED_CURRENCIES } from './fx.js';

export function mapDocTypeToExpenseCategory(docType) {
  const key = String(docType || '').trim().toLowerCase();
  const map = {
    flight: 'flight',
    hotel: 'lodging',
    lodging: 'lodging',
    accommodation: 'lodging',
    rail: 'transit',
    rail_ticket: 'transit',
    train: 'transit',
    transfer: 'transit',
    transport: 'transit',
    rental_car: 'transit',
    tour: 'activity',
    excursion: 'activity',
    attraction: 'activity',
    castle: 'activity',
    museum: 'activity',
    ticket: 'activity',
    viator: 'activity',
    getyourguide: 'activity',
    restaurant: 'dining',
    dining: 'dining',
    market: 'market',
  };
  return map[key] || 'other';
}

export function parseCost(rawCost, fallbackCurrency = 'PLN') {
  if (rawCost === null || rawCost === undefined || rawCost === '') return null;
  const str = String(rawCost).trim();
  if (!str) return null;

  const upper = str.toUpperCase();
  let currency = null;
  if (upper.includes('GBP') || str.includes('£')) {
    currency = 'GBP';
  } else if (upper.includes('USD') || str.includes('$')) {
    currency = 'USD';
  } else if (upper.includes('EUR') || str.includes('€')) {
    currency = 'EUR';
  } else if (
    upper.includes('PLN') ||
    /(?<![\p{L}\p{N}])(?:zł|zl)(?![\p{L}\p{N}])/iu.test(str)
  ) {
    currency = 'PLN';
  }

  if (!currency) {
    const fb = String(fallbackCurrency || 'PLN').trim().toUpperCase();
    currency = ALLOWED_CURRENCIES.includes(fb) ? fb : 'PLN';
  }

  // Collapse Polish/European space thousands separators (e.g. "1 420.20" -> "1420.20")
  let cleanStr = str.replace(/(\d)[\s\u00A0]+(\d)/g, '$1$2');
  // Repeat once in case of multi-group thousands (e.g. "1 234 567,89")
  cleanStr = cleanStr.replace(/(\d)[\s\u00A0]+(\d)/g, '$1$2');

  if (/,\d{2}(?!\d)/.test(cleanStr)) {
    cleanStr = cleanStr.replace(/\./g, '').replace(',', '.');
  } else {
    cleanStr = cleanStr.replace(/,/g, '');
  }

  const numMatch = cleanStr.match(/\d+(?:\.\d+)?/);
  const amount = numMatch ? parseFloat(numMatch[0]) : NaN;
  if (!Number.isFinite(amount) || amount <= 0) return null;

  return { amount: Math.round(amount * 100) / 100, currency };
}

export function buildEqualMemberSplits(totalAmount, members, fallbackMember) {
  const safeMembers = Array.isArray(members) && members.length > 0
    ? members
    : [fallbackMember];
  const totalCents = Math.round(Number(totalAmount || 0) * 100);
  const count = safeMembers.length;
  const baseCents = Math.floor(totalCents / count);
  const remCents = totalCents - baseCents * count;
  const basePct = Math.round(10000 / count) / 100;

  return safeMembers.map((m, idx) => ({
    userId: m.id,
    userName: m.name || m.email || 'Collaborator',
    amount: (baseCents + (idx < remCents ? 1 : 0)) / 100,
    pct: idx === count - 1
      ? Math.round((100 - basePct * (count - 1)) * 100) / 100
      : basePct,
  }));
}

export async function findExistingExpense(db, { documentId = null, itineraryItemId = null, journeyId, journeySlug = null }) {
  const jSlug = journeySlug || journeyId;
  if (documentId && itineraryItemId) {
    return db.prepare(
      `SELECT * FROM wayfinder_expenses
       WHERE (document_id = ? OR itinerary_item_id = ?)
         AND (journey_id = ? OR journey_id = ?)
       ORDER BY created_at ASC
       LIMIT 1`
    ).bind(documentId, itineraryItemId, journeyId, jSlug).first();
  }
  if (documentId) {
    return db.prepare(
      `SELECT * FROM wayfinder_expenses
       WHERE document_id = ?
         AND (journey_id = ? OR journey_id = ?)
       ORDER BY created_at ASC
       LIMIT 1`
    ).bind(documentId, journeyId, jSlug).first();
  }
  if (itineraryItemId) {
    return db.prepare(
      `SELECT * FROM wayfinder_expenses
       WHERE itinerary_item_id = ?
         AND (journey_id = ? OR journey_id = ?)
       ORDER BY created_at ASC
       LIMIT 1`
    ).bind(itineraryItemId, journeyId, jSlug).first();
  }
  return null;
}

/**
 * Prepares atomic D1 statements to insert or idempotently update an expense
 * linked to an imported booking.
 *
 * Settled / partial-settlement guardrail:
 * If an existing expense already has any settled split (is_settled = 1) or
 * recorded settlement rows in wayfinder_expense_settlements, split rows are
 * never deleted or rewritten when amount/currency changes.
 */
export async function buildExpenseSyncStatements(db, {
  existingExpense = null,
  journeyId,
  journeySlug = null,
  itineraryItemId,
  documentId = null,
  userId,
  payerName,
  docType,
  title,
  parsedCost,
  purchaseSite = null,
  paymentMethod = null,
  members = [],
  nowIso = new Date().toISOString(),
  fxConverter = computeUsdConversion,
}) {
  if (!parsedCost || !Number.isFinite(parsedCost.amount) || parsedCost.amount <= 0) {
    return {
      statements: [],
      expenseId: existingExpense?.id || null,
      expenseSynced: false,
      skipReason: 'missing_price',
      splitsPreserved: false,
    };
  }

  const jSlug = journeySlug || journeyId;
  const normalizedCur = normalizeCurrency(parsedCost.currency || 'PLN');
  const expenseCat = mapDocTypeToExpenseCategory(docType);
  const fx = await fxConverter(parsedCost.amount, normalizedCur);
  const memberSplits = buildEqualMemberSplits(parsedCost.amount, members, {
    id: userId,
    name: payerName || 'Traveler',
  });

  if (!existingExpense) {
    const expenseId = generateId();
    const statements = [
      db.prepare(
        `INSERT INTO wayfinder_expenses
         (id, journey_id, itinerary_item_id, document_id, user_id, paid_by_name, paid_by_user_id,
          category, description, amount_original, currency_original, amount_usd,
          exchange_rate, exchange_rate_date, exchange_rate_source, is_converted,
          paid_status, purchase_site, payment_method, verification_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, 'verified', ?)`
      ).bind(
        expenseId,
        journeyId,
        itineraryItemId,
        documentId,
        userId,
        payerName || 'Traveler',
        userId,
        expenseCat,
        title,
        parsedCost.amount,
        normalizedCur,
        fx.amountUsd,
        fx.exchangeRate,
        fx.exchangeRateDate,
        fx.exchangeRateSource,
        fx.isConverted,
        purchaseSite,
        paymentMethod,
        nowIso
      ),
    ];

    for (const split of memberSplits) {
      statements.push(
        db.prepare(
          `INSERT INTO wayfinder_expense_splits
           (id, expense_id, user_id, user_name, amount_owed, percentage, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(generateId(), expenseId, split.userId, split.userName, split.amount, split.pct, nowIso)
      );
    }

    return {
      statements,
      expenseId,
      expenseSynced: true,
      skipReason: null,
      splitsPreserved: false,
      action: 'created',
    };
  }

  // Existing expense: check settled and partial-settlement protections before touching splits
  const expenseId = existingExpense.id;
  const [prevSplitsRes, prevSettlementsRes] = await Promise.all([
    db.prepare(
      'SELECT id, user_id, is_settled, settled_at, settle_method FROM wayfinder_expense_splits WHERE expense_id = ?'
    ).bind(expenseId).all(),
    db.prepare(
      'SELECT id FROM wayfinder_expense_settlements WHERE expense_id = ? LIMIT 1'
    ).bind(expenseId).all().catch(() => ({ results: [] })),
  ]);

  const prevSplits = prevSplitsRes?.results || [];
  const hasSettledSplit = prevSplits.some((row) => Number(row?.is_settled) === 1);
  const hasPartialSettlement = (prevSettlementsRes?.results || []).length > 0;
  const amountChanged = Math.round(Number(existingExpense.amount_original || 0) * 100) !== Math.round(parsedCost.amount * 100);
  const currencyChanged = normalizeCurrency(existingExpense.currency_original || 'PLN') !== normalizedCur;

  if (hasSettledSplit || hasPartialSettlement) {
    // Preserve financial history: update safe descriptive/category metadata only; do not rewrite splits or settled amounts
    const safeUpdate = db.prepare(
      `UPDATE wayfinder_expenses
       SET category = ?,
           description = ?,
           purchase_site = COALESCE(?, purchase_site),
           payment_method = COALESCE(?, payment_method),
           itinerary_item_id = COALESCE(itinerary_item_id, ?),
           document_id = COALESCE(document_id, ?)
       WHERE id = ? AND (journey_id = ? OR journey_id = ?)`
    ).bind(
      expenseCat,
      title,
      purchaseSite,
      paymentMethod,
      itineraryItemId,
      documentId,
      expenseId,
      journeyId,
      jSlug
    );

    return {
      statements: [safeUpdate],
      expenseId,
      expenseSynced: true,
      skipReason: (amountChanged || currencyChanged) ? 'settled_splits_preserved' : null,
      splitsPreserved: true,
      action: 'updated_metadata_only',
    };
  }

  // No settled or partially-settled splits: safe to update amount, FX metadata, category, and splits atomically
  const statements = [
    db.prepare(
      `UPDATE wayfinder_expenses
       SET category = ?,
           amount_original = ?,
           currency_original = ?,
           amount_usd = ?,
           exchange_rate = ?,
           exchange_rate_date = ?,
           exchange_rate_source = ?,
           is_converted = ?,
           paid_by_name = ?,
           paid_by_user_id = ?,
           description = ?,
           purchase_site = COALESCE(?, purchase_site),
           payment_method = COALESCE(?, payment_method),
           itinerary_item_id = COALESCE(itinerary_item_id, ?),
           document_id = COALESCE(document_id, ?)
       WHERE id = ? AND (journey_id = ? OR journey_id = ?)`
    ).bind(
      expenseCat,
      parsedCost.amount,
      normalizedCur,
      fx.amountUsd,
      fx.exchangeRate,
      fx.exchangeRateDate,
      fx.exchangeRateSource,
      fx.isConverted,
      payerName || existingExpense.paid_by_name || 'Traveler',
      userId || existingExpense.paid_by_user_id,
      title,
      purchaseSite,
      paymentMethod,
      itineraryItemId,
      documentId,
      expenseId,
      journeyId,
      jSlug
    ),
    db.prepare('DELETE FROM wayfinder_expense_splits WHERE expense_id = ?').bind(expenseId),
  ];

  for (const split of memberSplits) {
    statements.push(
      db.prepare(
        `INSERT INTO wayfinder_expense_splits
         (id, expense_id, user_id, user_name, amount_owed, percentage, is_settled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      ).bind(generateId(), expenseId, split.userId, split.userName, split.amount, split.pct, nowIso)
    );
  }

  return {
    statements,
    expenseId,
    expenseSynced: true,
    skipReason: null,
    splitsPreserved: false,
    action: 'updated',
  };
}
