import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractSignedCurrency,
  parsePristineAuctionInvoiceText
} from '../src/utils/pdfInvoiceParser.js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const migration0013 = fs.readFileSync(path.join(__dirname, '../migrations/0013_import_batches_and_files.sql'), 'utf8');
const migration0014 = fs.readFileSync(path.join(__dirname, '../migrations/0014_item_detail_fields.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  for (const mig of [migration0013, migration0014]) {
    try {
      db.exec(mig);
    } catch (_) {
      // Ignore duplicate column/index errors already present in auction-schema.sql
    }
  }

  return {
    _raw: db,
    _failOnSqlPattern: null,
    prepare(sql) {
      let boundParams = [];
      const self = this;
      return {
        bind(...params) {
          boundParams = params;
          return this;
        },
        async first() {
          const stmt = db.prepare(sql);
          return stmt.get(...boundParams) || null;
        },
        async all() {
          const stmt = db.prepare(sql);
          return { results: stmt.all(...boundParams) };
        },
        async run() {
          if (self._failOnSqlPattern && self._failOnSqlPattern.test(sql)) {
            self._failOnSqlPattern = null;
            throw new Error('Simulated D1 write failure');
          }
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    }
  };
}

describe('Pristine Auction PDF Invoice Discount & Adjustment Parsing', () => {
  test('extractSignedCurrency handles negative and positive currency formats', () => {
    assert.deepStrictEqual(extractSignedCurrency('Armyatc22 Fan -$20.00'), {
      raw: '-$20.00', value: -20, abs: 20, isNegative: true
    });
    assert.deepStrictEqual(extractSignedCurrency('Armyatc22 Fan $-20.00'), {
      raw: '$-20.00', value: -20, abs: 20, isNegative: true
    });
    assert.deepStrictEqual(extractSignedCurrency('Promo Credit ($20.00)'), {
      raw: '($20.00)', value: -20, abs: 20, isNegative: true
    });
    assert.deepStrictEqual(extractSignedCurrency('Adjustment Total -20.00'), {
      raw: '-20.00', value: -20, abs: 20, isNegative: true
    });
    assert.deepStrictEqual(extractSignedCurrency('Shipping - $4.11'), {
      raw: '$4.11', value: 4.11, abs: 4.11, isNegative: false
    });
    assert.deepStrictEqual(extractSignedCurrency('Grand Total $4.37'), {
      raw: '$4.37', value: 4.37, abs: 4.37, isNegative: false
    });
  });

  test('Invoice #4824988: parses named negative adjustment row and Adjustment Total -$20.00 accurately', () => {
    const rawText = [
      'Pristine Auction',
      'Invoice #: 4824988',
      'Invoice Date: 12/10/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '12862710-1 8183938 Ken Griffey Jr. Signed Baseball Card (JSA) $18.46',
      'Auctions Won Total $18.46',
      'ADJUSTMENTS',
      'Description Amount',
      'Armyatc22 Fan -$20.00',
      'Adjustment Total -$20.00',
      'Shipping & Processing $4.11',
      'Tax $1.80',
      'Grand Total $4.37'
    ].join('\n');

    const parsed = parsePristineAuctionInvoiceText(rawText);
    assert.strictEqual(parsed.invoices.length, 1);
    assert.strictEqual(parsed.items.length, 1);

    const inv = parsed.invoices[0];
    assert.strictEqual(inv.invoice_ref, '4824988');
    assert.strictEqual(inv.base_total, 18.46);
    assert.strictEqual(inv.discount, 20.00);
    assert.strictEqual(inv.shipping, 4.11);
    assert.strictEqual(inv.tax, 1.80);

    const item = parsed.items[0];
    assert.strictEqual(item.unit_price, 18.46);
    assert.strictEqual(item.proration_weight, 1);
    assert.strictEqual(item.prorated_discount, 20.00);
    assert.strictEqual(item.prorated_shipping, 4.11);
    assert.strictEqual(item.prorated_tax, 1.80);
    assert.strictEqual(item.true_total_cost, 4.37);
    assert.strictEqual(parsed.summary.totalCapital, 4.37);
  });

  test('Standard Pristine invoice without discounts preserves shipping, tax, and buyer premium', () => {
    const rawText = [
      'Pristine Auction',
      'Invoice #: 4809173',
      'Invoice Date: 06/24/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '4809173-1 8192031 Shawn Kemp Signed Card (JSA) $25.00',
      'ADJUSTMENTS',
      'Buyer\'s Premium $4.25',
      'Shipping & Processing $5.50',
      'Sales Tax $2.10',
      'Grand Total $36.85'
    ].join('\n');

    const parsed = parsePristineAuctionInvoiceText(rawText);
    const inv = parsed.invoices[0];
    assert.strictEqual(inv.discount, 0);
    assert.strictEqual(inv.shipping, 5.50);
    assert.strictEqual(inv.tax, 6.35); // 2.10 tax + 4.25 buyer's premium
    assert.strictEqual(parsed.items[0].true_total_cost, 36.85);
  });

  test('Multiple discount rows plus Adjustment Total do not double-count discount', () => {
    const rawText = [
      'Invoice #: 4825001',
      'Invoice Date: 12/11/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '4825001-1 8199001 Signed Jersey (Beckett) $50.00',
      'ADJUSTMENTS',
      'Armyatc22 Fan -$15.00',
      'Loyalty Reward ($5.00)',
      'Adjustments Total -$20.00',
      'Shipping & Processing $6.00',
      'Tax $3.50',
      'Grand Total $39.50'
    ].join('\n');

    const parsed = parsePristineAuctionInvoiceText(rawText);
    assert.strictEqual(parsed.invoices[0].discount, 20.00);
    assert.strictEqual(parsed.items[0].prorated_discount, 20.00);
    assert.strictEqual(parsed.items[0].true_total_cost, 39.50);
  });

  test('Multi-item invoice with discount exceeding item subtotal reconciles exact cents to Grand Total', () => {
    const rawText = [
      'Invoice #: 4825002',
      'Invoice Date: 12/11/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '4825002-1 8199010 Signed Baseball (JSA) $10.00',
      '4825002-2 8199011 Signed Photo (PSA) $8.46',
      'ADJUSTMENTS',
      'Armyatc22 Fan -$20.00',
      'Adjustment Total -$20.00',
      'Shipping & Processing $4.11',
      'Tax $1.80',
      'Grand Total $4.37'
    ].join('\n');

    const parsed = parsePristineAuctionInvoiceText(rawText);
    assert.strictEqual(parsed.items.length, 2);
    const sumDiscount = Math.round(parsed.items.reduce((s, it) => s + it.prorated_discount, 0) * 100) / 100;
    const sumShipping = Math.round(parsed.items.reduce((s, it) => s + it.prorated_shipping, 0) * 100) / 100;
    const sumTax = Math.round(parsed.items.reduce((s, it) => s + it.prorated_tax, 0) * 100) / 100;
    const sumCost = Math.round(parsed.items.reduce((s, it) => s + it.true_total_cost, 0) * 100) / 100;

    assert.strictEqual(sumDiscount, 20.00);
    assert.strictEqual(sumShipping, 4.11);
    assert.strictEqual(sumTax, 1.80);
    assert.strictEqual(sumCost, 4.37);
    assert.strictEqual(parsed.summary.totalCapital, 4.37);
    for (const it of parsed.items) {
      assert.ok(it.true_total_cost >= 0, 'Item true_total_cost must be non-negative');
    }
  });

  test('Over-discounted invoice where discount exceeds item + shipping + tax clamps true_total_cost to $0.00', () => {
    const rawText = [
      'Invoice #: 4825003',
      'Invoice Date: 12/11/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '4825003-1 8199020 Signed Mini Helmet (JSA) $12.00',
      'ADJUSTMENTS',
      'Armyatc22 Fan $-20.00',
      'Adjustment Total $-20.00',
      'Shipping & Processing $4.11',
      'Tax $1.20',
      'Grand Total $0.00'
    ].join('\n');

    const parsed = parsePristineAuctionInvoiceText(rawText);
    assert.strictEqual(parsed.invoices[0].discount, 20.00);
    assert.strictEqual(parsed.items[0].true_total_cost, 0);
    assert.strictEqual(parsed.summary.totalCapital, 0);
  });
});

describe('POST /api/import/batch Pristine Discount Persistence & Re-Import Guard', () => {
  let mockDb;
  let authCookie;
  let env;
  const testUserId = 'usr-pristine-discount-test';

  beforeEach(async () => {
    mockDb = createMockD1();
    env = { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET };

    mockDb._raw.exec(`
      INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
      VALUES ('${testUserId}', 'pristine@techtrekgt.test', 'hash', 'Pristine Tester', 'user', 0, datetime('now'));
    `);

    const token = await createToken({
      userId: testUserId,
      email: 'pristine@techtrekgt.test',
      role: 'user',
      is_admin: 0
    }, TEST_JWT_SECRET);
    authCookie = `auth_token=${token}`;
  });

  test('persists invoice discount and item proration columns accurately for Invoice #4824988', async () => {
    const rawText = [
      'Pristine Auction',
      'Invoice #: 4824988',
      'Invoice Date: 12/10/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '12862710-1 8183938 Ken Griffey Jr. Signed Baseball Card (JSA) $18.46',
      'ADJUSTMENTS',
      'Armyatc22 Fan -$20.00',
      'Adjustment Total -$20.00',
      'Shipping & Processing $4.11',
      'Tax $1.80',
      'Grand Total $4.37'
    ].join('\n');
    const parsed = parsePristineAuctionInvoiceText(rawText);

    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        strategy: 'append',
        invoices: parsed.invoices,
        items: parsed.items,
        sales: [],
        comps: []
      })
    });

    const res = await batchImportPost({ request: req, env });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.success, true);

    const invRow = mockDb._raw.prepare(
      'SELECT base_total, discount, shipping, tax FROM auction_invoices WHERE user_id = ? AND invoice_ref = ?'
    ).get(testUserId, '4824988');
    assert.strictEqual(Number(invRow.base_total), 18.46);
    assert.strictEqual(Number(invRow.discount), 20.00);
    assert.strictEqual(Number(invRow.shipping), 4.11);
    assert.strictEqual(Number(invRow.tax), 1.80);

    const itemRow = mockDb._raw.prepare(
      'SELECT unit_price, proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost FROM auction_items WHERE user_id = ?'
    ).get(testUserId);
    assert.strictEqual(Number(itemRow.unit_price), 18.46);
    assert.strictEqual(Number(itemRow.proration_weight), 1);
    assert.strictEqual(Number(itemRow.prorated_discount), 20.00);
    assert.strictEqual(Number(itemRow.prorated_shipping), 4.11);
    assert.strictEqual(Number(itemRow.prorated_tax), 1.80);
    assert.strictEqual(Number(itemRow.true_total_cost), 4.37);
  });

  test('preserves $0.00 true_total_cost for fully promo-covered invoice without falling back to unit_price', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        strategy: 'append',
        invoices: [{
          invoice_ref: '4825003',
          description: 'Pristine Auction - Invoice #4825003',
          base_total: 12.00,
          discount: 20.00,
          shipping: 4.11,
          tax: 1.20,
          date_acquired: '2026-12-11'
        }],
        items: [{
          invoice_ref: '4825003',
          item_name: 'Signed Mini Helmet (JSA)',
          unit_price: 12.00,
          item_base_total: 12.00,
          proration_weight: 1,
          prorated_discount: 20.00,
          prorated_shipping: 4.11,
          prorated_tax: 1.20,
          true_total_cost: 0
        }],
        sales: [],
        comps: []
      })
    });

    const res = await batchImportPost({ request: req, env });
    assert.strictEqual(res.status, 200);
    const itemRow = mockDb._raw.prepare(
      'SELECT unit_price, prorated_discount, true_total_cost FROM auction_items WHERE user_id = ?'
    ).get(testUserId);
    assert.strictEqual(Number(itemRow.unit_price), 12.00);
    assert.strictEqual(Number(itemRow.prorated_discount), 20.00);
    assert.strictEqual(Number(itemRow.true_total_cost), 0);
  });

  test('re-importing existing invoice_ref updates discount and cost basis in place without duplicates or clobbering SKU/status', async () => {
    // Seed an earlier buggy import of Invoice #4824988 where discount was 0 and item is already Listed with a SKU
    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, created_at)
      VALUES ('inv-orig-4824988', '${testUserId}', '4824988', 'Pristine Auction - Invoice #4824988', 18.46, 0, 4.11, 1.80, '2026-12-10', datetime('now'));

      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, unit_price, item_base_total,
        proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
        status, platform, platform_fee_pct, platform_flat_fee, est_shipping_cost, target_margin_pct,
        current_list_price, sku, notes, created_at, updated_at
      ) VALUES (
        'item-orig-4824988', '${testUserId}', 'inv-orig-4824988', 'Ken Griffey Jr. Signed Baseball Card (JSA)', 18.46, 18.46,
        1, 0, 0, 0, 24.37,
        'Listed', 'eBay', 0.136, 0.40, 6.50, 0.15,
        49.99, 'OP-261210-KEEP', 'Lot #12862710-1', datetime('now'), datetime('now')
      );
    `);

    const rawText = [
      'Pristine Auction',
      'Invoice #: 4824988',
      'Invoice Date: 12/10/2026',
      'AUCTIONS WON',
      'Lot # Item # Description Final Price',
      '12862710-1 8183938 Ken Griffey Jr. Signed Baseball Card (JSA) $18.46',
      'ADJUSTMENTS',
      'Armyatc22 Fan -$20.00',
      'Adjustment Total -$20.00',
      'Shipping & Processing $4.11',
      'Tax $1.80',
      'Grand Total $4.37'
    ].join('\n');
    const parsed = parsePristineAuctionInvoiceText(rawText);

    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        strategy: 'append',
        invoices: parsed.invoices,
        items: parsed.items,
        sales: [],
        comps: []
      })
    });

    const res = await batchImportPost({ request: req, env });
    assert.strictEqual(res.status, 200);

    const invCount = mockDb._raw.prepare('SELECT COUNT(*) AS cnt FROM auction_invoices WHERE user_id = ?').get(testUserId).cnt;
    const itemCount = mockDb._raw.prepare('SELECT COUNT(*) AS cnt FROM auction_items WHERE user_id = ?').get(testUserId).cnt;
    assert.strictEqual(invCount, 1, 'Must not create duplicate invoice on re-import');
    assert.strictEqual(itemCount, 1, 'Must not create duplicate item on re-import');

    const inv = mockDb._raw.prepare('SELECT id, discount FROM auction_invoices WHERE user_id = ?').get(testUserId);
    assert.strictEqual(inv.id, 'inv-orig-4824988');
    assert.strictEqual(Number(inv.discount), 20.00);

    const item = mockDb._raw.prepare(
      'SELECT id, sku, status, current_list_price, prorated_discount, prorated_shipping, prorated_tax, true_total_cost FROM auction_items WHERE user_id = ?'
    ).get(testUserId);
    assert.strictEqual(item.id, 'item-orig-4824988');
    assert.strictEqual(item.sku, 'OP-261210-KEEP', 'Must preserve existing SKU');
    assert.strictEqual(item.status, 'Listed', 'Must preserve Listed status');
    assert.strictEqual(Number(item.current_list_price), 49.99, 'Must preserve current_list_price');
    assert.strictEqual(Number(item.prorated_discount), 20.00);
    assert.strictEqual(Number(item.prorated_shipping), 4.11);
    assert.strictEqual(Number(item.prorated_tax), 1.80);
    assert.strictEqual(Number(item.true_total_cost), 4.37);
  });

  test('compensating rollback restores pre-existing invoice and item if mid-batch write fails during re-import', async () => {
    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, created_at)
      VALUES ('inv-rb-4824988', '${testUserId}', '4824988', 'Original Invoice', 18.46, 0, 4.11, 1.80, '2026-12-10', datetime('now'));

      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, unit_price, item_base_total,
        proration_weight, prorated_discount, prorated_shipping, prorated_tax, true_total_cost,
        status, sku, notes, created_at, updated_at
      ) VALUES (
        'item-rb-4824988', '${testUserId}', 'inv-rb-4824988', 'Ken Griffey Jr. Signed Baseball Card (JSA)', 18.46, 18.46,
        1, 0, 0, 0, 24.37,
        'Listed', 'OP-261210-RB', 'Lot #12862710-1', datetime('now'), datetime('now')
      );
    `);

    // Trigger failure on the UPDATE auction_items statement
    mockDb._failOnSqlPattern = /UPDATE auction_items\s+SET unit_price/;

    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        strategy: 'append',
        invoices: [{
          invoice_ref: '4824988',
          description: 'Updated Invoice',
          base_total: 18.46,
          discount: 20.00,
          shipping: 4.11,
          tax: 1.80,
          date_acquired: '2026-12-10'
        }],
        items: [{
          invoice_ref: '4824988',
          item_name: 'Ken Griffey Jr. Signed Baseball Card (JSA)',
          unit_price: 18.46,
          prorated_discount: 20.00,
          prorated_shipping: 4.11,
          prorated_tax: 1.80,
          true_total_cost: 4.37,
          notes: 'Lot #12862710-1'
        }],
        sales: [],
        comps: []
      })
    });

    const res = await batchImportPost({ request: req, env });
    assert.strictEqual(res.status, 500);

    // Clear fault injector and verify pre-existing invoice and item were restored (not deleted!)
    mockDb._failOnSqlPattern = null;
    const inv = mockDb._raw.prepare('SELECT id, discount, description FROM auction_invoices WHERE id = ?').get('inv-rb-4824988');
    assert.ok(inv, 'Pre-existing invoice must NOT be deleted on rollback');
    assert.strictEqual(Number(inv.discount), 0);
    assert.strictEqual(inv.description, 'Original Invoice');

    const item = mockDb._raw.prepare('SELECT id, true_total_cost, sku FROM auction_items WHERE id = ?').get('item-rb-4824988');
    assert.ok(item, 'Pre-existing item must NOT be deleted on rollback');
    assert.strictEqual(Number(item.true_total_cost), 24.37);
    assert.strictEqual(item.sku, 'OP-261210-RB');
  });

  test('PUT /api/items/:id updates item_name and allows clearing nullable fields on imported items', async () => {
    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired, created_at)
      VALUES ('inv-edit-1', '${testUserId}', '5169728', 'Pristine Auction - Invoice #5169728', 87.75, 0, 4.55, 7.38, '2026-12-09', datetime('now'));

      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, athlete_person, category, authenticator, cert_number,
        unit_price, true_total_cost, status, platform, platform_fee_pct, platform_flat_fee,
        est_shipping_cost, target_margin_pct, current_list_price, notes, sku, created_at, updated_at
      ) VALUES (
        'item-edit-1', '${testUserId}', 'inv-edit-1', 'Pending Taylor Swift Signed "The Tortured Poets',
        'Pending Taylor Swift', 'Memorabilia', 'JSA', 'AB12345',
        87.75, 99.68, 'Available', 'eBay', 0.136, 0.40,
        6.50, 0.15, 199.99, 'Lot #13599196', 'OP-261209-EDIT', datetime('now'), datetime('now')
      );
    `);

    const req = new Request('https://techtrekgt.com/outpost/api/items/item-edit-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        item_name: 'Taylor Swift Signed The Tortured Poets Department CD',
        athlete_person: 'Taylor Swift',
        authenticator: null,
        cert_number: null,
        current_list_price: null,
        notes: null
      })
    });

    const res = await updateItemPut({ request: req, env });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.success, true);

    const row = mockDb._raw.prepare(
      'SELECT item_name, athlete_person, authenticator, cert_number, current_list_price, notes FROM auction_items WHERE id = ?'
    ).get('item-edit-1');
    assert.strictEqual(row.item_name, 'Taylor Swift Signed The Tortured Poets Department CD');
    assert.strictEqual(row.athlete_person, 'Taylor Swift');
    assert.strictEqual(row.authenticator, null);
    assert.strictEqual(row.cert_number, null);
    assert.strictEqual(row.current_list_price, null);
    assert.strictEqual(row.notes, null);
  });
});
