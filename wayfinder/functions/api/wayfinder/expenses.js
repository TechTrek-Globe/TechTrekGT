// TechTrek Wayfinder - Multi-Currency Expense Ledger API
// Manages trip expenses, participant split allocations, and settle-up payments.

import { resolveAgendaAccess, canEdit, canViewSensitive, getAgendaMembers } from '../../utils/agendaAccess.js';
import { computeUsdConversion, getPlnRateSnapshot, isValidCurrency, normalizeCurrency } from '../../utils/fx.js';
import { buildRecipientSummary, sendSettleUpSummaryEmail } from '../../utils/settleUpEmail.js';

const toCents = (val) => Math.round(Number(val || 0) * 100);
const fromCents = (cents) => Math.round(Number(cents || 0)) / 100;

function validatePositiveAmount(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const cents = toCents(num);
  if (cents <= 0) return null;
  return { amount: fromCents(cents), cents };
}

function validateSplitsAgainstTotal(splits, totalCents, fallbackUserId) {
  if (!Array.isArray(splits) || splits.length === 0) return { ok: true, normalized: [] };
  let sumCents = 0;
  const seenUsers = new Set();
  const normalized = [];

  for (const s of splits) {
    const uId = String(s.user_id || s.userId || fallbackUserId || '').trim();
    if (!uId) return { ok: false, error: 'Each split must include a valid user_id' };
    if (seenUsers.has(uId)) return { ok: false, error: 'Duplicate traveler found in split allocation' };
    seenUsers.add(uId);

    const amt = Number(s.amount_owed ?? s.amountOwed ?? 0);
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, error: 'Split amounts must be non-negative numbers' };
    const cents = toCents(amt);
    sumCents += cents;

    normalized.push({
      userId: uId,
      userName: String(s.user_name || s.userName || 'Member').trim() || 'Member',
      amount: fromCents(cents),
      cents,
      percentage: Number.isFinite(Number(s.percentage)) ? Math.round(Number(s.percentage) * 100) / 100 : 0,
    });
  }

  if (sumCents !== totalCents) {
    return {
      ok: false,
      error: `Split sum (${fromCents(sumCents).toFixed(2)}) must equal expense total (${fromCents(totalCents).toFixed(2)})`
    };
  }
  return { ok: true, normalized };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function chunkArray(items, size = 80) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function buildEqualSplits(totalAmount, members) {
  if (!Array.isArray(members) || members.length === 0) return [];
  const totalCents = Math.round(Number(totalAmount || 0) * 100);
  const count = members.length;
  const baseCents = Math.floor(totalCents / count);
  const remCents = totalCents - baseCents * count;
  const basePct = Math.round((10000 / count)) / 100;
  return members.map((m, idx) => ({
    userId: m.id,
    userName: m.name || m.email || 'Member',
    amount: (baseCents + (idx < remCents ? 1 : 0)) / 100,
    pct: idx === count - 1 ? Math.round((100 - basePct * (count - 1)) * 100) / 100 : basePct,
  }));
}

// Ensure database tables exist (isolate-scoped self-healing without hot-path ALTER TABLE)
let tablesReady = false;
let tablesInitPromise = null;

async function ensureTables(db) {
  if (!db || tablesReady) return;
  if (tablesInitPromise) return tablesInitPromise;
  tablesInitPromise = (async () => {
    try {
      await db.batch([
        db.prepare(`
          CREATE TABLE IF NOT EXISTS wayfinder_expenses (
            id                   TEXT PRIMARY KEY,
            journey_id           TEXT NOT NULL,
            itinerary_item_id    TEXT,
            document_id          TEXT,
            user_id              TEXT NOT NULL,
            paid_by_name         TEXT,
            paid_by_user_id      TEXT,
            category             TEXT NOT NULL DEFAULT 'other',
            description          TEXT NOT NULL,
            amount_original      REAL,
            currency_original    TEXT DEFAULT 'PLN',
            amount_usd           REAL,
            exchange_rate        REAL,
            exchange_rate_date   TEXT,
            exchange_rate_source TEXT,
            is_converted         INTEGER NOT NULL DEFAULT 0,
            is_refundable        INTEGER NOT NULL DEFAULT 0,
            refund_status        TEXT NOT NULL DEFAULT 'na',
            cancellation_deadline TEXT,
            paid_status          TEXT NOT NULL DEFAULT 'paid',
            verification_status  TEXT NOT NULL DEFAULT 'unverified',
            purchase_site        TEXT,
            payment_method       TEXT,
            notes                TEXT,
            created_at           TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `),
        db.prepare(`
          CREATE TABLE IF NOT EXISTS wayfinder_expense_splits (
            id              TEXT PRIMARY KEY,
            expense_id      TEXT NOT NULL,
            user_id         TEXT NOT NULL,
            user_name       TEXT,
            amount_owed     REAL NOT NULL,
            percentage      REAL,
            is_settled      INTEGER NOT NULL DEFAULT 0,
            settled_at      TEXT,
            settle_method   TEXT,
            created_at      TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `),
        db.prepare(`
          CREATE TABLE IF NOT EXISTS wayfinder_expense_settlements (
            id              TEXT PRIMARY KEY,
            journey_id      TEXT NOT NULL,
            expense_id      TEXT,
            split_id        TEXT,
            from_user_id    TEXT NOT NULL,
            from_user_name  TEXT NOT NULL,
            to_user_id      TEXT NOT NULL,
            to_user_name    TEXT NOT NULL,
            amount          REAL NOT NULL,
            currency        TEXT NOT NULL DEFAULT 'PLN',
            settled_date    TEXT NOT NULL DEFAULT (date('now')),
            method          TEXT NOT NULL DEFAULT 'cash',
            notes           TEXT,
            created_at      TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `)
      ]);
      tablesReady = true;
    } catch (err) {
      console.warn('[expenses] table initialization note:', err.message);
    } finally {
      tablesInitPromise = null;
    }
  })();
  return tablesInitPromise;
}

export async function handleExpenses(context, url, method) {
  const { env, user } = context;
  const db = env.DB;
  if (!db) return json({ error: 'Database binding not available' }, 503);

  if (method !== 'GET') {
    await ensureTables(db);
  }

  const journeyId = url.searchParams.get('journey_id') || url.searchParams.get('journeyId') || 'poland-christmas-2026';
  const pathParts = url.pathname.split('/').filter(Boolean);
  // URL structure: /api/wayfinder/expenses or /api/wayfinder/expenses/:id or /api/wayfinder/expenses/settle
  const lastSegment = pathParts[pathParts.length - 1];
  const isSettleAction = lastSegment === 'settle';
  const isPresetAction = lastSegment === 'preset';
  const isEmailSummaryAction = lastSegment === 'email-summary';
  const isIdRoute = !isSettleAction && !isPresetAction && !isEmailSummaryAction && lastSegment !== 'expenses';
  const expenseId = isIdRoute ? lastSegment : null;

  try {
    if (!user?.userId) return json({ error: 'Authentication required' }, 401);

    const access = await resolveAgendaAccess(env, journeyId, user);
    const journey = access.journey;
    if (!journey) {
      return json({ error: 'Journey not found' }, 404);
    }
    // Expenses are restricted to owner, share admin and platform admin
    if (!canViewSensitive(access.role)) {
      return json({ error: 'Forbidden' }, 403);
    }

    // 1. GET /api/wayfinder/expenses - Fetch all expenses, splits, and settlements
    if (method === 'GET') {
      const [expensesQuery, settlementsQuery] = await Promise.all([
        db.prepare(`
          SELECT * FROM wayfinder_expenses
          WHERE journey_id = ? OR journey_id = ?
          ORDER BY created_at DESC
        `).bind(journey.id, journey.slug).all(),
        db.prepare(`
          SELECT * FROM wayfinder_expense_settlements
          WHERE journey_id = ? OR journey_id = ?
          ORDER BY settled_date DESC, created_at DESC
        `).bind(journey.id, journey.slug).all()
      ]);

      const expenses = expensesQuery.results || [];

      // Fetch all splits for these expenses in SQLite bind-safe chunks
      let splits = [];
      if (expenses.length > 0) {
        for (const idChunk of chunkArray(expenses.map(e => e.id), 80)) {
          const splitsQuery = await db.prepare(`
            SELECT * FROM wayfinder_expense_splits
            WHERE expense_id IN (${idChunk.map(() => '?').join(',')})
          `).bind(...idChunk).all();
          splits.push(...(splitsQuery.results || []));
        }
      }

      // Group splits by expense_id
      const splitsMap = {};
      for (const s of splits) {
        if (!splitsMap[s.expense_id]) splitsMap[s.expense_id] = [];
        splitsMap[s.expense_id].push(s);
      }

      const enrichedExpenses = expenses.map(e => ({
        ...e,
        splits: splitsMap[e.id] || []
      }));

      return json({
        journey_id: journey.id,
        expenses: enrichedExpenses,
        settlements: settlementsQuery.results || []
      });
    }

    // 1b. POST /api/wayfinder/expenses/email-summary - Email colored settle-up summary to a trip member
    if (method === 'POST' && isEmailSummaryAction) {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers cannot send summary emails' }, 403);
      }
      const body = await context.request.json().catch(() => ({}));
      const recipientUserId = String(body.recipient_user_id || body.user_id || '').trim();
      const displayCurrency = normalizeCurrency(body.display_currency || 'USD');
      const tripDays = Math.max(1, Math.min(365, Number(body.trip_days) || 10));

      if (!recipientUserId) {
        return json({ error: 'recipient_user_id is required' }, 400);
      }

      const activeMembers = await getAgendaMembers(env, journey);
      const recipient = activeMembers.find((m) => m.id === recipientUserId);
      if (!recipient) {
        return json({ error: 'Recipient is not an active member of this journey' }, 404);
      }
      if (!recipient.email) {
        return json({ error: `No email address on file for ${recipient.name}` }, 400);
      }

      const [expensesQuery, settlementsQuery, fxSnap] = await Promise.all([
        db.prepare(`
          SELECT * FROM wayfinder_expenses
          WHERE journey_id = ? OR journey_id = ?
          ORDER BY created_at DESC
        `).bind(journey.id, journey.slug).all(),
        db.prepare(`
          SELECT * FROM wayfinder_expense_settlements
          WHERE journey_id = ? OR journey_id = ?
          ORDER BY settled_date DESC, created_at DESC
        `).bind(journey.id, journey.slug).all(),
        getPlnRateSnapshot(),
      ]);

      const expRows = expensesQuery.results || [];
      let allSplits = [];
      if (expRows.length > 0) {
        for (const idChunk of chunkArray(expRows.map((e) => e.id), 80)) {
          const sq = await db.prepare(
            `SELECT * FROM wayfinder_expense_splits WHERE expense_id IN (${idChunk.map(() => '?').join(',')})`
          ).bind(...idChunk).all();
          allSplits.push(...(sq.results || []));
        }
      }
      const splitsByExp = {};
      for (const s of allSplits) {
        if (!splitsByExp[s.expense_id]) splitsByExp[s.expense_id] = [];
        splitsByExp[s.expense_id].push(s);
      }
      const enriched = expRows.map((e) => ({ ...e, splits: splitsByExp[e.id] || [] }));

      const summary = buildRecipientSummary({
        recipient,
        expenses: enriched,
        settlements: settlementsQuery.results || [],
        displayCurrency,
        plnPerUnit: fxSnap.plnPerUnit,
        tripDays,
      });

      const senderMember = activeMembers.find((m) => m.id === user.userId);
      const senderName = senderMember?.name || user.name || user.email || 'Trip Organizer';
      const ledgerUrl = `https://techtrekgt.com/wayfinder/${encodeURIComponent(journey.slug || journey.id)}/private/expenses?tab=${encodeURIComponent(`person:${recipient.id}`)}`;

      const sendRes = await sendSettleUpSummaryEmail(env, {
        recipient,
        journeyTitle: journey.title || 'Poland Christmas 2026',
        summary,
        ledgerUrl,
        senderName,
      });

      if (!sendRes?.sent) {
        return json({ error: sendRes?.error || 'Failed to send summary email' }, 502);
      }

      const auditId = `aud-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      await db.prepare(
        'INSERT INTO wayfinder_audit_events (id, user_id, journey_id, entity_type, entity_id, action, target_user_id, target_email, metadata_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        auditId,
        user.userId,
        journey.id,
        'expense_summary_email',
        recipient.id,
        'send_settle_email',
        recipient.id,
        recipient.email,
        `currency=${displayCurrency}; net=${summary.net}; items=${summary.itemRows.length}`
      ).run().catch(() => {});

      return json({
        success: true,
        sent: true,
        recipient_name: recipient.name,
        recipient_email: recipient.email,
        net: summary.net,
        currency: displayCurrency,
      });
    }

    // 2. POST /api/wayfinder/expenses/settle - Record a full or partial debt settlement
    if (method === 'POST' && isSettleAction) {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }
      const body = await context.request.json().catch(() => ({}));
      const {
        from_user_id,
        from_user_name = 'Member',
        to_user_id,
        to_user_name = 'Member',
        amount,
        currency = 'PLN',
        method: payMethod = 'cash',
        notes = '',
        expense_id = null,
        split_id = null
      } = body;

      if (!from_user_id || !to_user_id) {
        return json({ error: 'from_user_id and to_user_id are required' }, 400);
      }
      if (String(from_user_id) === String(to_user_id)) {
        return json({ error: 'Payer and recipient must be different travelers' }, 400);
      }

      const validAmt = validatePositiveAmount(amount);
      if (!validAmt) {
        return json({ error: 'Settlement amount must be a positive number' }, 400);
      }
      if (!isValidCurrency(currency)) {
        return json({ error: 'Unsupported currency code' }, 400);
      }
      const normCurrency = normalizeCurrency(currency);

      let targetSplit = null;
      let shouldMarkSplitSettled = false;

      if (split_id) {
        // Verify split belongs to this journey and inspect prior settlements in integer cents
        targetSplit = await db.prepare(`
          SELECT s.*, e.currency_original, e.journey_id AS exp_journey_id
          FROM wayfinder_expense_splits s
          INNER JOIN wayfinder_expenses e ON e.id = s.expense_id
          WHERE s.id = ? AND (e.journey_id = ? OR e.journey_id = ?)
        `).bind(split_id, journey.id, journey.slug).first();

        if (!targetSplit) {
          return json({ error: 'Referenced expense split not found in this journey' }, 404);
        }
        if (expense_id && targetSplit.expense_id !== expense_id) {
          return json({ error: 'split_id does not belong to the specified expense_id' }, 400);
        }
        if (Number(targetSplit.is_settled) === 1) {
          return json({ error: 'This split is already fully settled' }, 409);
        }

        const existingRows = await db.prepare(
          'SELECT amount FROM wayfinder_expense_settlements WHERE split_id = ? AND (journey_id = ? OR journey_id = ?)'
        ).bind(split_id, journey.id, journey.slug).all();

        let settledSoFarCents = 0;
        for (const r of existingRows.results || []) {
          settledSoFarCents += toCents(r.amount);
        }
        const owedCents = toCents(targetSplit.amount_owed);
        const newTotalCents = settledSoFarCents + validAmt.cents;

        if (newTotalCents > owedCents) {
          const remaining = fromCents(Math.max(0, owedCents - settledSoFarCents)).toFixed(2);
          return json({
            error: `Overpayment rejected: remaining balance for this split is ${remaining} ${normalizeCurrency(targetSplit.currency_original || normCurrency)}`
          }, 409);
        }

        shouldMarkSplitSettled = newTotalCents === owedCents;
      }

      const settleId = `stl-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const settleStmts = [
        db.prepare(`
          INSERT INTO wayfinder_expense_settlements (
            id, journey_id, from_user_id, from_user_name, to_user_id, to_user_name,
            amount, currency, settled_date, method, notes, expense_id, split_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, date('now'), ?, ?, ?, ?, datetime('now'))
        `).bind(
          settleId,
          journey.id,
          from_user_id,
          String(from_user_name || 'Member').trim(),
          to_user_id,
          String(to_user_name || 'Member').trim(),
          validAmt.amount,
          normCurrency,
          String(payMethod || 'cash').trim(),
          String(notes || '').trim(),
          targetSplit ? targetSplit.expense_id : expense_id,
          split_id
        )
      ];

      // Mark split settled ONLY when cumulative integer-cent settlements equal amount_owed
      if (split_id && shouldMarkSplitSettled) {
        settleStmts.push(
          db.prepare(`
            UPDATE wayfinder_expense_splits
            SET is_settled = 1, settled_at = datetime('now'), settle_method = ?, updated_at = datetime('now')
            WHERE id = ? AND expense_id IN (SELECT id FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = ?)
          `).bind(String(payMethod || 'cash').trim(), split_id, journey.id, journey.slug)
        );
      }

      await db.batch(settleStmts);
      return json({
        success: true,
        settlement_id: settleId,
        split_fully_settled: shouldMarkSplitSettled
      });
    }

    // 2b. DELETE /api/wayfinder/expenses/settle - Undo / remove a recorded settlement
    if (method === 'DELETE' && isSettleAction) {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }
      const settleId = url.searchParams.get('settlement_id') || url.searchParams.get('id');
      const splitId = url.searchParams.get('split_id');

      if (splitId) {
        await db.batch([
          db.prepare('UPDATE wayfinder_expense_splits SET is_settled = 0, settled_at = NULL, settle_method = NULL, updated_at = datetime(\'now\') WHERE id = ? AND expense_id IN (SELECT id FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = ?)').bind(splitId, journey.id, journey.slug),
          db.prepare('DELETE FROM wayfinder_expense_settlements WHERE split_id = ? AND (journey_id = ? OR journey_id = ?)').bind(splitId, journey.id, journey.slug)
        ]);
        return json({ success: true, un_settled_split: splitId });
      }

      if (settleId) {
        const stl = await db.prepare('SELECT * FROM wayfinder_expense_settlements WHERE id = ? AND (journey_id = ? OR journey_id = ?)').bind(settleId, journey.id, journey.slug).first();
        if (!stl) return json({ error: 'Settlement not found' }, 404);
        const delStmts = [];
        if (stl.split_id) {
          delStmts.push(
            db.prepare('UPDATE wayfinder_expense_splits SET is_settled = 0, settled_at = NULL, settle_method = NULL, updated_at = datetime(\'now\') WHERE id = ? AND expense_id IN (SELECT id FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = ?)').bind(stl.split_id, journey.id, journey.slug)
          );
        }
        delStmts.push(
          db.prepare('DELETE FROM wayfinder_expense_settlements WHERE id = ? AND (journey_id = ? OR journey_id = ?)').bind(settleId, journey.id, journey.slug)
        );
        await db.batch(delStmts);
        return json({ success: true, deleted_settlement: settleId });
      }

      return json({ error: 'settlement_id or split_id required' }, 400);
    }

    // 3. POST /api/wayfinder/expenses/preset - Seed sample planning expenses for active members
    if (method === 'POST' && isPresetAction) {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }

      const rawMembers = await getAgendaMembers(env, journey);
      const members = rawMembers.length > 0
        ? rawMembers
        : [{ id: user.userId, name: user.name || user.email || 'Traveler', role: 'owner' }];
      const primaryPayer = members.find((m) => m.id === user.userId) || members[0];
      const secondaryPayer = members[1] || primaryPayer;

      const presets = [
        {
          desc: 'Transatlantic Airfare (Example Template)',
          cat: 'flight',
          amount: 1200.00,
          cur: 'USD',
          payer: secondaryPayer,
          site: 'Airline Direct',
          method: 'Credit Card'
        },
        {
          desc: 'Krakow City Center Hotel Stay (Example Template)',
          cat: 'lodging',
          amount: 1400.00,
          cur: 'PLN',
          payer: primaryPayer,
          site: 'Hotel Direct',
          method: 'Credit Card'
        },
        {
          desc: 'Wroclaw Boutique Stay (Example Template)',
          cat: 'lodging',
          amount: 1100.00,
          cur: 'PLN',
          payer: primaryPayer,
          site: 'Booking Platform',
          method: 'Credit Card'
        },
        {
          desc: 'PKP Intercity Rail Transfers (Example Template)',
          cat: 'transit',
          amount: 320.00,
          cur: 'PLN',
          payer: secondaryPayer,
          site: 'PKP Intercity',
          method: 'Apple Pay'
        },
        {
          desc: 'Guided Heritage Excursion (Example Template)',
          cat: 'activity',
          amount: 240.00,
          cur: 'USD',
          payer: primaryPayer,
          site: 'Tour Operator',
          method: 'Apple Pay'
        },
        {
          desc: 'Christmas Market Dining & Mulled Wine (Example Template)',
          cat: 'dining',
          amount: 140.00,
          cur: 'PLN',
          payer: secondaryPayer,
          site: 'Christmas Market',
          method: 'Cash (PLN)'
        }
      ];

      const existingDescs = await db.prepare(
        'SELECT description FROM wayfinder_expenses WHERE journey_id = ? OR journey_id = ?'
      ).bind(journey.id, journey.slug).all();
      const existingSet = new Set((existingDescs.results || []).map(r => r.description));
      const toInsert = presets.filter(p => !existingSet.has(p.desc));

      if (toInsert.length === 0) {
        return json({ success: true, seeded: 0, message: 'All template expenses already added' });
      }

      const presetStmts = [];
      for (const p of toInsert) {
        const newId = `exp-preset-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const payer = p.payer || primaryPayer;
        const splits = buildEqualSplits(p.amount, members);

        const fx = await computeUsdConversion(p.amount, p.cur);

        presetStmts.push(
          db.prepare(`
            INSERT INTO wayfinder_expenses (
              id, journey_id, user_id, paid_by_name, paid_by_user_id, category, description,
              amount_original, currency_original, amount_usd,
              exchange_rate, exchange_rate_date, exchange_rate_source, is_converted,
              paid_status, purchase_site, payment_method, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, datetime('now'))
          `).bind(
            newId,
            journey.id,
            payer.id,
            payer.name,
            payer.id,
            p.cat,
            p.desc,
            p.amount,
            p.cur,
            fx.amountUsd,
            fx.exchangeRate,
            fx.exchangeRateDate,
            fx.exchangeRateSource,
            fx.isConverted,
            p.site || null,
            p.method || null
          )
        );

        for (const s of splits) {
          const splitId = `spl-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          presetStmts.push(
            db.prepare(`
              INSERT INTO wayfinder_expense_splits (
                id, expense_id, user_id, user_name, amount_owed, percentage, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
            `).bind(splitId, newId, s.userId, s.userName, s.amount, s.pct)
          );
        }
      }

      for (const stmtChunk of chunkArray(presetStmts, 80)) {
        await db.batch(stmtChunk);
      }
      return json({ success: true, seeded: toInsert.length });
    }

    // 4. POST /api/wayfinder/expenses - Add new expense
    if (method === 'POST') {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }
      const body = await context.request.json().catch(() => ({}));
      const {
        description,
        category = 'other',
        amount_original,
        currency_original = 'PLN',
        exchange_rate = null,
        exchange_rate_date = null,
        exchange_rate_source = null,
        paid_by_name = user.email || 'You',
        paid_by_id,
        paid_by_user_id,
        purchase_site = null,
        payment_method = null,
        splits = [],
        notes = ''
      } = body;

      const cleanDesc = String(description || '').trim();
      if (!cleanDesc) {
        return json({ error: 'description is required' }, 400);
      }
      const validAmt = validatePositiveAmount(amount_original);
      if (!validAmt) {
        return json({ error: 'amount_original must be a positive number' }, 400);
      }
      if (!isValidCurrency(currency_original)) {
        return json({ error: 'Unsupported currency_original code' }, 400);
      }
      const normCurrency = normalizeCurrency(currency_original);

      const splitCheck = validateSplitsAgainstTotal(splits, validAmt.cents, user.userId);
      if (!splitCheck.ok) {
        return json({ error: splitCheck.error }, 400);
      }

      const payerUserId = paid_by_user_id || paid_by_id || user.userId;
      const payerName = String(paid_by_name || user.name || user.email || 'Member').trim();
      const newExpenseId = `exp-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

      const fx = await computeUsdConversion(validAmt.amount, normCurrency, {
        manualRate: exchange_rate,
        rateDate: exchange_rate_date,
        rateSource: exchange_rate_source,
      });

      const postStmts = [
        db.prepare(`
          INSERT INTO wayfinder_expenses (
            id, journey_id, user_id, paid_by_name, paid_by_user_id, category, description,
            amount_original, currency_original, amount_usd,
            exchange_rate, exchange_rate_date, exchange_rate_source, is_converted,
            paid_status, purchase_site, payment_method, notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, datetime('now'))
        `).bind(
          newExpenseId,
          journey.id,
          payerUserId,
          payerName,
          payerUserId,
          String(category || 'other').trim(),
          cleanDesc,
          validAmt.amount,
          normCurrency,
          fx.amountUsd,
          fx.exchangeRate,
          fx.exchangeRateDate,
          fx.exchangeRateSource,
          fx.isConverted,
          purchase_site || null,
          payment_method || null,
          String(notes || '').trim()
        )
      ];

      // Insert validated splits
      for (const s of splitCheck.normalized) {
        const splitId = `spl-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        postStmts.push(
          db.prepare(`
            INSERT INTO wayfinder_expense_splits (
              id, expense_id, user_id, user_name, amount_owed, percentage, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
          `).bind(splitId, newExpenseId, s.userId, s.userName, s.amount, s.percentage)
        );
      }

      await db.batch(postStmts);
      return json({ success: true, id: newExpenseId });
    }

    // 4b. PUT /api/wayfinder/expenses/:id - Update an existing expense and upsert splits in place
    if (method === 'PUT') {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }
      const body = await context.request.json().catch(() => ({}));
      const targetExpenseId = expenseId || url.searchParams.get('id') || body.id;
      if (!targetExpenseId) {
        return json({ error: 'expense ID is required for update' }, 400);
      }
      const ownedExpense = await db.prepare('SELECT * FROM wayfinder_expenses WHERE id = ? AND (journey_id = ? OR journey_id = ?)').bind(targetExpenseId, journey.id, journey.slug).first();
      if (!ownedExpense) return json({ error: 'Expense not found' }, 404);

      const {
        description,
        category = 'other',
        amount_original,
        currency_original = 'PLN',
        exchange_rate = null,
        exchange_rate_date = null,
        exchange_rate_source = null,
        paid_by_name,
        paid_by_user_id,
        paid_by_id,
        purchase_site = null,
        payment_method = null,
        splits = [],
        notes = ''
      } = body;

      const cleanDesc = String(description || '').trim();
      if (!cleanDesc) {
        return json({ error: 'description is required' }, 400);
      }
      const validAmt = validatePositiveAmount(amount_original);
      if (!validAmt) {
        return json({ error: 'amount_original must be a positive number' }, 400);
      }
      if (!isValidCurrency(currency_original)) {
        return json({ error: 'Unsupported currency_original code' }, 400);
      }
      const normCurrency = normalizeCurrency(currency_original);

      const splitCheck = validateSplitsAgainstTotal(splits, validAmt.cents, user.userId);
      if (!splitCheck.ok) {
        return json({ error: splitCheck.error }, 400);
      }

      const payerUserId = paid_by_user_id || paid_by_id || user.userId;
      const payerName = String(paid_by_name || user.email || 'You').trim();

      const preserveExistingRate =
        !exchange_rate &&
        ownedExpense.currency_original === normCurrency &&
        Number(ownedExpense.exchange_rate) > 0;

      const fx = await computeUsdConversion(validAmt.amount, normCurrency, {
        manualRate: exchange_rate || (preserveExistingRate ? ownedExpense.exchange_rate : null),
        rateDate: exchange_rate ? exchange_rate_date : (preserveExistingRate ? ownedExpense.exchange_rate_date : null),
        rateSource: exchange_rate ? (exchange_rate_source || 'manual') : (preserveExistingRate ? ownedExpense.exchange_rate_source : null),
      });

      const putStmts = [
        db.prepare(`
          UPDATE wayfinder_expenses
          SET description = ?,
              category = ?,
              amount_original = ?,
              currency_original = ?,
              amount_usd = ?,
              exchange_rate = ?,
              exchange_rate_date = ?,
              exchange_rate_source = ?,
              is_converted = ?,
              paid_by_name = ?,
              paid_by_user_id = ?,
              purchase_site = ?,
              payment_method = ?,
              notes = ?
          WHERE id = ? AND (journey_id = ? OR journey_id = ?)
        `).bind(
          cleanDesc,
          String(category || 'other').trim(),
          validAmt.amount,
          normCurrency,
          fx.amountUsd,
          fx.exchangeRate,
          fx.exchangeRateDate,
          fx.exchangeRateSource,
          fx.isConverted,
          payerName,
          payerUserId,
          purchase_site || null,
          payment_method || null,
          String(notes || '').trim(),
          targetExpenseId,
          journey.id,
          journey.slug
        )
      ];

      // Upsert splits in place so split_id stays stable; block removing/changing settled splits
      if (splitCheck.normalized.length > 0) {
        const [existingSplitsRes, linkedSettleRes] = await Promise.all([
          db.prepare('SELECT * FROM wayfinder_expense_splits WHERE expense_id = ?').bind(targetExpenseId).all(),
          db.prepare('SELECT split_id, COUNT(*) AS cnt FROM wayfinder_expense_settlements WHERE expense_id = ? AND split_id IS NOT NULL GROUP BY split_id').bind(targetExpenseId).all()
        ]);
        const existingRows = existingSplitsRes.results || [];
        const existingByUser = new Map(existingRows.map((r) => [r.user_id, r]));
        const settledSplitCounts = new Map((linkedSettleRes.results || []).map((r) => [r.split_id, Number(r.cnt || 0)]));
        const incomingUsers = new Set(splitCheck.normalized.map((s) => s.userId));

        // Guard: cannot remove a traveler whose split has linked settlements
        for (const es of existingRows) {
          const hasSettlements = Number(es.is_settled) === 1 || (settledSplitCounts.get(es.id) || 0) > 0;
          if (!incomingUsers.has(es.user_id) && hasSettlements) {
            return json({
              error: `Cannot remove ${es.user_name || 'traveler'} from this expense because their split has recorded settlements. Undo the settlement first.`
            }, 409);
          }
        }

        // Guard: cannot change amount_owed on a split that already has linked settlements
        for (const incoming of splitCheck.normalized) {
          const existing = existingByUser.get(incoming.userId);
          if (!existing) continue;
          const hasSettlements = Number(existing.is_settled) === 1 || (settledSplitCounts.get(existing.id) || 0) > 0;
          if (hasSettlements && toCents(existing.amount_owed) !== incoming.cents) {
            return json({
              error: `Cannot change amount owed for ${existing.user_name || 'traveler'} because their split has recorded settlements. Undo the settlement first.`
            }, 409);
          }
        }

        // Delete only removed unsettled splits
        for (const es of existingRows) {
          if (!incomingUsers.has(es.user_id)) {
            putStmts.push(
              db.prepare('DELETE FROM wayfinder_expense_splits WHERE id = ? AND expense_id = ?').bind(es.id, targetExpenseId)
            );
          }
        }

        // Update existing splits in place (preserving split_id) or insert newly added splits
        for (const s of splitCheck.normalized) {
          const existing = existingByUser.get(s.userId);
          if (existing) {
            const changed =
              toCents(existing.amount_owed) !== s.cents ||
              Math.abs(Number(existing.percentage || 0) - s.percentage) >= 0.01 ||
              (existing.user_name || '') !== s.userName;
            if (changed) {
              putStmts.push(
                db.prepare(`
                  UPDATE wayfinder_expense_splits
                  SET user_name = ?, amount_owed = ?, percentage = ?, updated_at = datetime('now')
                  WHERE id = ? AND expense_id = ?
                `).bind(s.userName, s.amount, s.percentage, existing.id, targetExpenseId)
              );
            }
          } else {
            const splitId = `spl-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
            putStmts.push(
              db.prepare(`
                INSERT INTO wayfinder_expense_splits (
                  id, expense_id, user_id, user_name, amount_owed, percentage, is_settled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 0, datetime('now'), datetime('now'))
              `).bind(splitId, targetExpenseId, s.userId, s.userName, s.amount, s.percentage)
            );
          }
        }
      }

      await db.batch(putStmts);
      return json({ success: true, updated: targetExpenseId });
    }

    // 5. DELETE /api/wayfinder/expenses/:id - Remove an expense and cascade linked settlements/splits
    if (method === 'DELETE' && expenseId) {
      if (!canEdit(access.role)) {
        return json({ error: 'Permission denied: viewers have read-only access' }, 403);
      }
      const ownedExpense = await db.prepare('SELECT id FROM wayfinder_expenses WHERE id = ? AND (journey_id = ? OR journey_id = ?)').bind(expenseId, journey.id, journey.slug).first();
      if (!ownedExpense) return json({ error: 'Expense not found' }, 404);

      await db.batch([
        db.prepare('DELETE FROM wayfinder_expense_settlements WHERE expense_id = ? AND (journey_id = ? OR journey_id = ?)').bind(expenseId, journey.id, journey.slug),
        db.prepare('DELETE FROM wayfinder_expense_splits WHERE expense_id = ?').bind(expenseId),
        db.prepare('DELETE FROM wayfinder_expenses WHERE id = ? AND (journey_id = ? OR journey_id = ?)').bind(expenseId, journey.id, journey.slug)
      ]);

      return json({ success: true, deleted: expenseId });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    console.error('[expenses] error:', err);
    return json({ error: 'Internal server error' }, 500);
  }
}
