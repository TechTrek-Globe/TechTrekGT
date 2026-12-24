import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyBookingCategory,
  heuristicParseDocument,
  mapExtractionToFields,
} from '../functions/api/wayfinder/gemini-parser.js';
import {
  extractContentFromMime,
  handleInboundEmail,
} from '../functions/api/wayfinder/email-worker.js';
import {
  parseCost,
  mapDocTypeToExpenseCategory,
  buildEqualMemberSplits,
  findExistingExpense,
  buildExpenseSyncStatements,
} from '../functions/utils/expenseSync.js';

function createRecordingDb({
  inbox = null,
  journey = null,
  existingItemByMsgId = null,
  existingExpense = null,
  prevSplits = [],
  prevSettlements = [],
  members = [],
} = {}) {
  const executed = [];
  const prepare = (sql) => {
    const stmt = {
      sql,
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      async first() {
        executed.push({ sql, args: this.args });
        if (sql.includes('FROM wayfinder_email_inboxes')) return inbox;
        if (sql.includes('FROM wayfinder_journeys')) return journey;
        if (sql.includes('FROM wayfinder_itinerary_items') && sql.includes("instr(COALESCE(notes, ''), ?) > 0")) return existingItemByMsgId;
        if (sql.includes('FROM wayfinder_itinerary_items')) return null;
        if (sql.includes('FROM wayfinder_expenses')) return existingExpense;
        if (sql.includes('FROM users WHERE id = ?')) return { id: 'usr-1', name: 'Owner', email: 'owner@example.com' };
        return null;
      },
      async all() {
        if (sql.includes('FROM wayfinder_expense_splits')) return { results: prevSplits };
        if (sql.includes('FROM wayfinder_expense_settlements')) return { results: prevSettlements };
        if (sql.includes('FROM wayfinder_agenda_shares')) return { results: members };
        return { results: [] };
      },
      async run() {
        executed.push({ sql, args: this.args });
        return { meta: { changes: 1 } };
      },
    };
    return stmt;
  };
  return {
    executed,
    prepare,
    async batch(stmts) {
      for (const s of stmts) {
        executed.push({ sql: s.sql, args: s.args });
      }
      return stmts.map(() => ({ meta: { changes: 1 } }));
    },
  };
}

const stubFx = async (amount, currency) => {
  const rate = currency === 'PLN' ? 0.25 : currency === 'EUR' ? 1.08 : currency === 'GBP' ? 1.27 : 1.0;
  return {
    amountUsd: Math.round(amount * rate * 100) / 100,
    exchangeRate: rate,
    exchangeRateDate: '2026-12-01',
    exchangeRateSource: 'test-nbp',
    isConverted: currency === 'USD' ? 0 : 1,
  };
};

describe('Issue 1: Inbound email MIME parsing & audit safety', () => {
  it('prefers text/plain over CSS-heavy text/html in multipart/alternative', async () => {
    const mime = [
      'From: tickets@example.com',
      'To: TT351825.poland-christmas-2026@techtrekgt.com',
      'Subject: Wawel Royal Castle Tickets',
      'Content-Type: multipart/alternative; boundary="bnd123"',
      '',
      '--bnd123',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Wawel Royal Castle timed entry admission ticket on 2026-12-05. Total: 120 zł. Confirmation: WAWEL99.',
      '--bnd123',
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<html><head><style>.btn { color: #123456; background: red; }</style></head><body><script>alert(1)</script><p>Castle ticket</p></body></html>',
      '--bnd123--',
    ].join('\r\n');

    const res = await extractContentFromMime({ raw: new TextEncoder().encode(mime) });
    assert.match(res.text, /Wawel Royal Castle timed entry/);
    assert.equal(res.text.includes('#123456'), false);
    assert.equal(res.text.includes('alert(1)'), false);
  });

  it('strips style and script blocks when only text/html is present', async () => {
    const mime = [
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<html><head><style>body { font-family: Arial; }</style></head><body><script>const x = 1;</script><p>Malbork Castle&nbsp;Ticket 85 PLN</p></body></html>',
    ].join('\r\n');

    const res = await extractContentFromMime({ raw: new TextEncoder().encode(mime) });
    assert.equal(res.text.includes('font-family'), false);
    assert.equal(res.text.includes('const x'), false);
    assert.match(res.text, /Malbork Castle Ticket 85 PLN/);
  });

  it('does NOT insert wayfinder_audit_events for completely unknown recipients (guardrail 2)', async () => {
    const db = createRecordingDb({ inbox: null, journey: null });
    await handleInboundEmail({
      to: 'unknown@techtrekgt.com',
      from: 'sender@example.com',
      headers: new Map([['subject', 'Test']]),
      raw: new TextEncoder().encode('Subject: Test\r\n\r\nHello'),
    }, { DB: db });

    const auditInserts = db.executed.filter((q) => q.sql.includes('INSERT INTO wayfinder_audit_events'));
    assert.equal(auditInserts.length, 0);
  });

  it('matches token via X-Original-To and audits duplicate Message-ID when journey exists', async () => {
    const db = createRecordingDb({
      inbox: { id: 'inb-1', user_id: 'usr-1', journey_id: 'poland-christmas-2026', inbox_token: '351825' },
      journey: { id: 'poland-christmas-2026', slug: 'poland-christmas-2026', start_date: '2026-12-04' },
      existingItemByMsgId: { id: 'item-existing-1' },
    });

    await handleInboundEmail({
      to: 'forward@techtrekgt.com',
      from: 'tickets@example.com',
      headers: new Map([
        ['x-original-to', 'TT351825.poland-christmas-2026@techtrekgt.com'],
        ['message-id', '<dup-123@example.com>'],
        ['subject', 'Wawel Castle Ticket'],
      ]),
      raw: new TextEncoder().encode('Content-Type: text/plain\r\n\r\nWawel Castle entry on 2026-12-05. Total: 120 zł.'),
    }, { DB: db });

    const dupAudit = db.executed.filter(
      (q) => q.sql.includes('INSERT INTO wayfinder_audit_events') && q.sql.includes('email_import_duplicate')
    );
    assert.equal(dupAudit.length, 1);
  });

  it('uses instr() literal matching for >80-char Message-ID containing % and _ (no LIKE complexity error)', async () => {
    const longMsgId = `<CAB_very_long%message_id_${'a1b2c3d4'.repeat(9)}%end_tag@mail.example.com>`;
    assert.ok(longMsgId.length > 80);

    const db = createRecordingDb({
      inbox: { id: 'inb-1', user_id: 'usr-1', journey_id: 'poland-christmas-2026', inbox_token: '351825' },
      journey: { id: 'poland-christmas-2026', slug: 'poland-christmas-2026', start_date: '2026-12-04' },
      existingItemByMsgId: { id: 'item-malbork-existing' },
    });

    await handleInboundEmail({
      to: 'TT351825.poland-christmas-2026@techtrekgt.com',
      from: 'tickets@example.com',
      headers: new Map([
        ['message-id', longMsgId],
        ['subject', 'Fwd: Your Malbork Castle Tickets'],
      ]),
      raw: new TextEncoder().encode('Content-Type: text/plain\r\n\r\nMalbork Castle entry on 2026-12-11. Total: 85 PLN.'),
    }, { DB: db });

    const dedupeQueries = db.executed.filter((q) => q.sql.includes('FROM wayfinder_itinerary_items') && q.sql.includes('notes'));
    assert.equal(dedupeQueries.length, 1);
    assert.ok(dedupeQueries[0].sql.includes("instr(COALESCE(notes, ''), ?) > 0"));
    assert.equal(/\bLIKE\b/i.test(dedupeQueries[0].sql), false);
    assert.equal(dedupeQueries[0].args[2], `Message-ID: ${longMsgId}`);

    const dupAudit = db.executed.filter(
      (q) => q.sql.includes('INSERT INTO wayfinder_audit_events') && q.sql.includes('email_import_duplicate')
    );
    assert.equal(dupAudit.length, 1);
  });
});

describe('Issue 2: Castle Tickets vs Rail classification (Unicode Polish boundaries)', () => {
  it('classifies Wawel Royal Castle tickets mentioning Royal Trail, kolejka, and train station as excursion', () => {
    const parsed = heuristicParseDocument({
      text: 'Wawel Royal Castle timed entry admission ticket along the Royal Trail. Wejście bez kolejki, kolejny termin 2026-12-05. 15 min walk from main train station. Wartość: 120 zł.',
      filename: 'wawel-castle-tickets.pdf',
    });
    assert.equal(parsed.item_type, 'excursion');
    assert.equal(mapDocTypeToExpenseCategory(parsed.item_type), 'activity');
    assert.equal(parsed.price, 120);
    assert.equal(parsed.currency, 'PLN');
  });

  it('classifies Malbork Castle ticket with "timed entry slot" as excursion (never flight or rail)', () => {
    const parsed = heuristicParseDocument({
      text: 'Malbork Castle Museum entry ticket, timed entry slot 10:30, 2026-12-11. Cena: 85 PLN.',
      filename: 'malbork-castle.pdf',
    });
    assert.equal(parsed.item_type, 'excursion');
    assert.equal(parsed.price, 85);
    assert.equal(parsed.currency, 'PLN');
  });

  it('guardrail reclassifies a mistaken model rail output for Castle Tickets to excursion', () => {
    const corrected = classifyBookingCategory({
      title: 'Castle Tickets - Wawel Royal Castle',
      provider: 'Zamek Królewski na Wawelu',
      text: 'Royal Trail admission ticket, bez kolejki, 120 zł',
      currentType: 'rail',
    });
    assert.equal(corrected, 'excursion');
  });

  it('keeps PKP Intercity and Koleje Śląskie tickets classified as rail', () => {
    const pkp = heuristicParseDocument({
      text: 'PKP Intercity IC 58 Galicja Kraków Główny -> Wrocław Główny, wagon 272, intercity.pl, 2026-12-07. Razem: 145,50 zł.',
      filename: 'pkp-ticket.pdf',
    });
    assert.equal(pkp.item_type, 'rail');
    assert.equal(mapDocTypeToExpenseCategory(pkp.item_type), 'transit');
    assert.equal(pkp.price, 145.5);
    assert.equal(pkp.currency, 'PLN');

    const ks = heuristicParseDocument({
      text: 'Bilet kolejowy Koleje Śląskie Katowice -> Gliwice, 2026-12-06. Wartość: 18,50 zł.',
      filename: 'koleje-slaskie.pdf',
    });
    assert.equal(ks.item_type, 'rail');
    assert.equal(mapDocTypeToExpenseCategory(ks.item_type), 'transit');
    assert.equal(ks.price, 18.5);
    assert.equal(ks.currency, 'PLN');
  });

  it('preserves hotel and flight classifications', () => {
    const hotel = heuristicParseDocument({
      text: 'Hotel Altus Palace Wrocław. Check-in: 2026-12-07, Check-out: 2026-12-09. Paid 1 420,20 zł.',
      filename: 'altus-palace.pdf',
    });
    assert.equal(hotel.item_type, 'hotel');
    assert.equal(mapDocTypeToExpenseCategory(hotel.item_type), 'lodging');

    const flight = heuristicParseDocument({
      text: 'Delta Air Lines DL 9208 ATL to KRK boarding pass 2026-12-04. Total: $990.00.',
      filename: 'delta-dl9208.pdf',
    });
    assert.equal(flight.item_type, 'flight');
    assert.equal(mapDocTypeToExpenseCategory(flight.item_type), 'flight');
  });
});

describe('Issue 3: Polish price parsing, Expense Ledger sync, and settled-split safety', () => {
  it('parses whole-number PLN, comma-decimal PLN, USD, EUR, GBP, and fallback currency', () => {
    assert.deepEqual(parseCost('120 zł'), { amount: 120, currency: 'PLN' });
    assert.deepEqual(parseCost('85 PLN'), { amount: 85, currency: 'PLN' });
    assert.deepEqual(parseCost('1 420,50 zł'), { amount: 1420.5, currency: 'PLN' });
    assert.deepEqual(parseCost('$62.00'), { amount: 62, currency: 'USD' });
    assert.deepEqual(parseCost('€48,00'), { amount: 48, currency: 'EUR' });
    assert.deepEqual(parseCost('£30'), { amount: 30, currency: 'GBP' });
    assert.deepEqual(parseCost('99.50', 'EUR'), { amount: 99.5, currency: 'EUR' });
    assert.equal(parseCost(''), null);
    assert.equal(parseCost('0 PLN'), null);
  });

  it('always emits an editable total_cost field in mapExtractionToFields when price is missing', () => {
    const fields = mapExtractionToFields({
      item_type: 'excursion',
      title: 'Castle Tickets',
      provider: 'Wawel Castle',
      price: null,
      currency: null,
      confidence: 'medium',
    });
    const costField = fields.find((f) => f.field_name === 'total_cost');
    assert.ok(costField, 'total_cost field must be emitted so user can enter price in Review modal');
    assert.equal(costField.extracted_value, '');
    assert.equal(costField.confidence, 'low');
  });

  it('creates expense and balanced splits for imported Castle Tickets', async () => {
    const db = createRecordingDb();
    const res = await buildExpenseSyncStatements(db, {
      existingExpense: null,
      journeyId: 'poland-christmas-2026',
      journeySlug: 'poland-christmas-2026',
      itineraryItemId: 'item-castle-1',
      documentId: 'doc-castle-1',
      userId: 'usr-1',
      payerName: 'Traveler 1',
      docType: 'excursion',
      title: 'Wawel Royal Castle Tickets',
      parsedCost: { amount: 120.01, currency: 'PLN' },
      members: [
        { id: 'usr-1', name: 'Traveler 1' },
        { id: 'usr-2', name: 'Traveler 2' },
      ],
      fxConverter: stubFx,
    });

    assert.equal(res.expenseSynced, true);
    assert.equal(res.action, 'created');
    assert.equal(res.statements.length, 3); // 1 expense + 2 splits
    assert.equal(res.statements[0].args[7], 'activity'); // category
    assert.equal(res.statements[0].args[9], 120.01); // amount_original
    assert.equal(res.statements[0].args[10], 'PLN');
    const splits = buildEqualMemberSplits(120.01, [
      { id: 'usr-1', name: 'Traveler 1' },
      { id: 'usr-2', name: 'Traveler 2' },
    ]);
    assert.equal(Math.round((splits[0].amount + splits[1].amount) * 100), 12001);
  });

  it('preserves settled splits and avoids corrupting amounts on re-approval (guardrail 4)', async () => {
    const db = createRecordingDb({
      prevSplits: [
        { id: 'spl-1', user_id: 'usr-1', is_settled: 1, settled_at: '2026-12-01', settle_method: 'zelle' },
        { id: 'spl-2', user_id: 'usr-2', is_settled: 0, settled_at: null, settle_method: null },
      ],
    });
    const res = await buildExpenseSyncStatements(db, {
      existingExpense: {
        id: 'exp-castle-1',
        amount_original: 120,
        currency_original: 'PLN',
        paid_by_name: 'Traveler 1',
        paid_by_user_id: 'usr-1',
      },
      journeyId: 'poland-christmas-2026',
      journeySlug: 'poland-christmas-2026',
      itineraryItemId: 'item-castle-1',
      documentId: 'doc-castle-1',
      userId: 'usr-1',
      payerName: 'Traveler 1',
      docType: 'excursion',
      title: 'Wawel Royal Castle Tickets (Updated)',
      parsedCost: { amount: 150, currency: 'PLN' },
      members: [
        { id: 'usr-1', name: 'Traveler 1' },
        { id: 'usr-2', name: 'Traveler 2' },
      ],
      fxConverter: stubFx,
    });

    assert.equal(res.expenseSynced, true);
    assert.equal(res.splitsPreserved, true);
    assert.equal(res.skipReason, 'settled_splits_preserved');
    assert.equal(res.action, 'updated_metadata_only');
    assert.equal(res.statements.length, 1); // metadata UPDATE only; zero DELETE FROM wayfinder_expense_splits
    assert.equal(res.statements[0].sql.includes('DELETE FROM wayfinder_expense_splits'), false);
  });

  it('skips expense creation cleanly when price is missing', async () => {
    const db = createRecordingDb();
    const res = await buildExpenseSyncStatements(db, {
      existingExpense: null,
      journeyId: 'poland-christmas-2026',
      itineraryItemId: 'item-no-price',
      documentId: 'doc-no-price',
      userId: 'usr-1',
      payerName: 'Traveler 1',
      docType: 'excursion',
      title: 'Castle Ticket (No Price)',
      parsedCost: null,
      fxConverter: stubFx,
    });

    assert.equal(res.expenseSynced, false);
    assert.equal(res.skipReason, 'missing_price');
    assert.equal(res.statements.length, 0);
  });

  it('matches existing expense by either document_id or itinerary_item_id', async () => {
    const db = createRecordingDb({
      existingExpense: { id: 'exp-linked-1' },
    });
    const found = await findExistingExpense(db, {
      documentId: 'doc-1',
      itineraryItemId: 'item-1',
      journeyId: 'poland-christmas-2026',
      journeySlug: 'poland-christmas-2026',
    });
    assert.equal(found?.id, 'exp-linked-1');
  });
});
