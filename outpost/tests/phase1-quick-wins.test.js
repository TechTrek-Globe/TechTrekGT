import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeListingReadiness,
  matchesDataHealthFilter,
  getCategoryShippingDefault
} from '../src/utils/listingReadiness.js';
import { onRequestPost as invoicesPost } from '../functions/api/invoices/index.js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1({ failBatchOnCount = null } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  let batchCallCount = 0;

  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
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
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(statements) {
      batchCallCount += 1;
      if (failBatchOnCount !== null && batchCallCount === failBatchOnCount) {
        throw new Error('Simulated D1 batch failure');
      }
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    }
  };
}

describe('Phase 1: listingReadiness & Data Health Helpers', () => {
  test('computeListingReadiness returns 6/6 Ready for complete memorabilia item', () => {
    const res = computeListingReadiness({
      category: 'Jerseys',
      image_url: 'https://example.com/jersey.jpg',
      unit_price: 120,
      true_total_cost: 135,
      est_shipping_cost: 16,
      item_condition: 'New without tags',
      authenticator: 'JSA',
      cert_number: 'WP123456',
      min_sell_price: 185,
      suggested_list_price: 229.99
    });
    assert.equal(res.score, 6);
    assert.equal(res.maxScore, 6);
    assert.equal(res.level, 'ready');
    assert.deepEqual(res.missing, []);
  });

  test('computeListingReadiness counts Vine $0 items as passing cost check and skips cert for general retail', () => {
    const res = computeListingReadiness({
      category: 'Electronics',
      is_vinescout: 1,
      unit_price: 0,
      true_total_cost: 0,
      est_shipping_cost: 9.5,
      item_condition: 'New',
      image_count: 2,
      min_sell_price: 35,
      suggested_list_price: 59.99
    });
    assert.equal(res.score, 6);
    assert.equal(res.level, 'ready');
    assert.equal(res.checks.cost, true);
    assert.equal(res.checks.cert, true);
    assert.ok(res.passed.includes('Cost basis set'));
    assert.ok(res.passed.includes('No COA required'));
  });

  test('computeListingReadiness flags missing photo, cert, shipping, and below-floor price', () => {
    const res = computeListingReadiness({
      category: 'Helmet',
      unit_price: 90,
      true_total_cost: 90,
      est_shipping_cost: 0,
      item_condition: '',
      authenticator: 'Beckett',
      cert_number: '',
      min_sell_price: 120,
      current_list_price: 95
    });
    assert.equal(res.score, 1);
    assert.equal(res.level, 'blocked');
    assert.equal(res.checks.photo, false);
    assert.equal(res.checks.shipping, false);
    assert.equal(res.checks.condition, false);
    assert.equal(res.checks.cert, false);
    assert.equal(res.checks.floor, false);
    assert.equal(res.checks.belowFloor, true);
  });

  test('matchesDataHealthFilter detects missing_photo, missing_cert, zero_shipping, and below_floor', () => {
    const item = {
      category: 'Jersey',
      image_url: '',
      authenticator: 'JSA',
      cert_number: '',
      est_shipping_cost: 0,
      current_list_price: 80,
      min_sell_price: 100
    };
    assert.equal(matchesDataHealthFilter(item, 'missing_photo'), true);
    assert.equal(matchesDataHealthFilter(item, 'missing_cert'), true);
    assert.equal(matchesDataHealthFilter(item, 'zero_shipping'), true);
    assert.equal(matchesDataHealthFilter(item, 'below_floor'), true);

    const retail = {
      category: 'Electronics',
      image_url: 'https://example.com/a.jpg',
      authenticator: '',
      cert_number: '',
      est_shipping_cost: 9.5,
      current_list_price: 120,
      min_sell_price: 80
    };
    assert.equal(matchesDataHealthFilter(retail, 'missing_cert'), false);
    assert.equal(matchesDataHealthFilter(retail, 'below_floor'), false);
  });

  test('getCategoryShippingDefault respects framing bump and 6.95 baseline', () => {
    assert.equal(getCategoryShippingDefault('Framed Photo'), 18.00);
    assert.equal(getCategoryShippingDefault('Jersey', 'Framed'), 18.00);
    assert.equal(getCategoryShippingDefault('Guitar'), 45.00);
    assert.equal(getCategoryShippingDefault('Bat'), 14.50);
    assert.equal(getCategoryShippingDefault('Electronics'), 6.95);
    assert.equal(getCategoryShippingDefault('Books & Media'), 6.95);
  });
});

describe('Phase 1: POST /api/invoices Structured Fields, Validation & Rollback', () => {
  let mockDb;
  let authCookie;
  const userId = 'usr-phase1-inv';

  beforeEach(async () => {
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(userId, 'phase1-inv@techtrekgt.test', 'hash', 'Phase1 Inv', 'user', 0);

    const token = await createToken({ userId, email: 'phase1-inv@techtrekgt.test', role: 'user', is_admin: 0 }, TEST_JWT_SECRET);
    authCookie = `auth_token=${token}`;
  });

  test('persists Vine/Amazon structured fields and dual-writes primary photo into auction_item_images', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: authCookie
      },
      body: JSON.stringify({
        invoice_ref: 'AMZ-PHASE1-001',
        description: 'Amazon Vine Intake',
        is_vinescout: true,
        items: [
          {
            item_name: 'Sony WH-1000XM5 Headphones',
            category: 'Electronics',
            unit_price: 0,
            est_shipping_cost: 9.5,
            item_condition: 'New',
            asin: 'B09XS7JWHH',
            order_id: '112-1234567-7654321',
            image_url: 'https://m.media-amazon.com/images/I/test-headphones.jpg',
            is_vinescout: true,
            etv: 349.99,
            tax_cost: 77.0,
            brand: 'Sony',
            model: 'WH-1000XM5',
            storage_location: 'Shelf B-2',
            cert_number: ''
          }
        ]
      })
    });

    const res = await invoicesPost({ request: req, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
    const data = await res.json();
    assert.equal(res.status, 201);
    assert.equal(data.success, true);

    const savedItem = mockDb._raw.prepare('SELECT * FROM auction_items WHERE user_id = ?').get(userId);
    assert.equal(savedItem.asin, 'B09XS7JWHH');
    assert.equal(savedItem.order_id, '112-1234567-7654321');
    assert.equal(savedItem.image_url, 'https://m.media-amazon.com/images/I/test-headphones.jpg');
    assert.equal(savedItem.is_vinescout, 1);
    assert.equal(savedItem.etv, 349.99);
    assert.equal(savedItem.tax_cost, 77.0);

    assert.equal(savedItem.storage_location, 'Shelf B-2');
    const parsedAttrs = JSON.parse(savedItem.attributes);
    assert.equal(parsedAttrs.brand, 'Sony');
    assert.equal(parsedAttrs.model, 'WH-1000XM5');
    assert.equal(parsedAttrs.asin, 'B09XS7JWHH');

    const imgRows = mockDb._raw.prepare('SELECT * FROM auction_item_images WHERE item_id = ?').all(savedItem.id);
    assert.equal(imgRows.length, 1);
    assert.equal(imgRows[0].image_url, 'https://m.media-amazon.com/images/I/test-headphones.jpg');
    assert.equal(imgRows[0].is_primary, 1);
    assert.equal(imgRows[0].sort_order, 0);
  });

  test('rejects negative etv/tax_cost and disallowed attributes keys with 400', async () => {
    const negReq = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        invoice_ref: 'AMZ-NEG-1',
        items: [{ item_name: 'Bad ETV', unit_price: 0, etv: -10 }]
      })
    });
    const negRes = await invoicesPost({ request: negReq, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
    assert.equal(negRes.status, 400);

    const badAttrReq = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        invoice_ref: 'AMZ-ATTR-1',
        items: [{ item_name: 'Bad Attr', unit_price: 25, attributes: { unauthorized_admin_flag: true } }]
      })
    });
    const badAttrRes = await invoicesPost({ request: badAttrReq, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
    assert.equal(badAttrRes.status, 400);
  });

  test('executes AUDIT-001 compensating rollback deleting invoice and images on batch failure', async () => {
    const failingDb = createMockD1({ failBatchOnCount: 1 });
    failingDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(userId, 'phase1-inv@techtrekgt.test', 'hash', 'Phase1 Inv', 'user', 0);

    const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        invoice_ref: 'ROLLBACK-TEST-1',
        items: [{ item_name: 'Rollback Item', unit_price: 50, image_url: 'https://example.com/a.jpg' }]
      })
    });

    const res = await invoicesPost({ request: req, env: { DB: failingDb, JWT_SECRET: TEST_JWT_SECRET } });
    assert.equal(res.status, 500);

    const invCount = failingDb._raw.prepare('SELECT COUNT(*) as c FROM auction_invoices WHERE user_id = ?').get(userId).c;
    const itemCount = failingDb._raw.prepare('SELECT COUNT(*) as c FROM auction_items WHERE user_id = ?').get(userId).c;
    const imgCount = failingDb._raw.prepare('SELECT COUNT(*) as c FROM auction_item_images WHERE user_id = ?').get(userId).c;
    assert.equal(invCount, 0);
    assert.equal(itemCount, 0);
    assert.equal(imgCount, 0);
  });
});

describe('Phase 1: POST /api/import/batch Structured Fields & Category Normalization', () => {
  let mockDb;
  let authCookie;
  const userId = 'usr-phase1-batch';

  beforeEach(async () => {
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(userId, 'phase1-batch@techtrekgt.test', 'hash', 'Phase1 Batch', 'user', 0);

    const token = await createToken({ userId, email: 'phase1-batch@techtrekgt.test', role: 'user', is_admin: 0 }, TEST_JWT_SECRET);
    authCookie = `auth_token=${token}`;
  });

  test('normalizes Memorabilia fallback to Other Memorabilia and persists structured fields', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        invoices: [
          {
            id: 'inv-p1-batch-1',
            invoice_ref: 'BATCH-P1-001',
            description: 'Mixed Batch'
          }
        ],
        items: [
          {
            id: 'item-p1-batch-1',
            invoice_id: 'inv-p1-batch-1',
            item_name: 'Vintage Signed Magazine',
            category: 'Memorabilia',
            unit_price: 45,
            true_total_cost: 50,
            asin: 'B000BATCH1',
            order_id: 'ORD-BATCH-99',
            image_url: 'https://example.com/mag.jpg',
            is_vinescout: true,
            etv: 45,
            tax_cost: 9.9,
            authenticator: 'PSA/DNA',
            storage_location: 'Bin A4',
            attributes: { brand: 'Sports Illustrated', inscription: 'HOF 99' }
          },
          {
            id: 'item-p1-batch-2',
            invoice_id: 'inv-p1-batch-1',
            item_name: 'Mystery Uncategorized Item',
            unit_price: 20,
            true_total_cost: 22
          }
        ]
      })
    });

    const res = await batchImportPost({ request: req, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.success, true);

    const row1 = mockDb._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-p1-batch-1');
    const row2 = mockDb._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-p1-batch-2');
    assert.equal(row1.category, 'Other Memorabilia');
    assert.equal(row2.category, 'Other Memorabilia');
    assert.equal(row1.asin, 'B000BATCH1');
    assert.equal(row1.order_id, 'ORD-BATCH-99');
    assert.equal(row1.image_url, 'https://example.com/mag.jpg');
    assert.equal(row1.is_vinescout, 1);
    assert.equal(row1.etv, 45);
    assert.equal(row1.tax_cost, 9.9);
    assert.equal(row1.storage_location, 'Bin A4');
    assert.equal(row1.authenticator, 'PSA/DNA');
    assert.equal(JSON.parse(row1.attributes).inscription, 'HOF 99');
  });
});
