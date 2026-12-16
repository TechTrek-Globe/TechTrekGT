import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITEM_CONDITIONS,
  isAuthenticUsedMemorabilia,
  isPristineAuctionItem,
  resolveDefaultItemCondition
} from '../src/utils/itemCategories.js';
import { parsePristineAuctionInvoiceText } from '../src/utils/pdfInvoiceParser.js';
import { resolvePlatformCondition } from '../src/utils/platformListingRules.js';
import { resolveEbayConditionId } from '../functions/api/ebay/tokenHelper.js';
import { onRequestPost as invoicesPost } from '../functions/api/invoices/index.js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let p = [];
      return {
        bind(...a) { p = a; return this; },
        async first() { return db.prepare(sql).get(...p) || null; },
        async all() { return { results: db.prepare(sql).all(...p) }; },
        async run() { const i = db.prepare(sql).run(...p); return { success: true, meta: { changes: i.changes } }; }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

describe('Pristine condition helpers', () => {
  test('ITEM_CONDITIONS includes Like New and Authentic Used', () => {
    assert.ok(ITEM_CONDITIONS.includes('Like New'));
    assert.ok(ITEM_CONDITIONS.includes('Authentic Used / Game-Used'));
  });

  test('isAuthenticUsedMemorabilia detects used signals and honors negations', () => {
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Game-Used Baseball Signed' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Stage-Played Guitar' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Used drumstick signed' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ notes: 'New/unused jersey' }), false);
    assert.equal(isAuthenticUsedMemorabilia({ notes: 'non-stage-played display guitar' }), false);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Signed Jersey' }), false);
  });

  test('isPristineAuctionItem excludes Amazon/Vine and matches Pristine refs', () => {
    assert.equal(isPristineAuctionItem({}, { invoice_ref: '4876044' }), true);
    assert.equal(isPristineAuctionItem({}, { description: 'Pristine Auction - Invoice #1', invoice_ref: 'X1' }), true);
    assert.equal(isPristineAuctionItem({ source_vendor: 'Pristine Auction' }, {}), true);
    assert.equal(isPristineAuctionItem({ is_vinescout: 1 }, { invoice_ref: '4876044' }), false);
    assert.equal(isPristineAuctionItem({}, { invoice_ref: 'AMAZON-B0ABC-2026' }), false);
  });

  test('resolveDefaultItemCondition defaults, detects used, preserves explicit', () => {
    assert.equal(resolveDefaultItemCondition({ item_name: 'Signed Jersey' }, { invoice_ref: '4876044' }), 'Like New');
    assert.equal(resolveDefaultItemCondition({ item_name: 'Game-Used Bat Signed' }, { invoice_ref: '4876044' }), 'Authentic Used / Game-Used');
    assert.equal(resolveDefaultItemCondition({ item_condition: 'Excellent' }, { invoice_ref: '4876044' }), 'Excellent');
    assert.equal(resolveDefaultItemCondition({ item_name: 'Widget' }, { invoice_ref: 'AMAZON-B0X' }), '');
  });
});

describe('Pristine PDF parser defaults', () => {
  test('lots default to Like New, game-used lots to Authentic Used', () => {
    const text = [
      'Invoice #: 4900001',
      'AUCTIONS WON',
      '4900001-1 8192031 Shawn Kemp Signed Jersey $20.00',
      '4900001-2 8192032 Mike Trout Game-Used Signed Baseball $30.00',
      'ADJUSTMENTS',
      'Sales Tax $1.00'
    ].join('\n');
    const res = parsePristineAuctionInvoiceText(text, '2026-01-01');
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].item_condition, 'Like New');
    assert.equal(res.items[0].source_vendor, 'Pristine Auction');
    assert.equal(res.items[1].item_condition, 'Authentic Used / Game-Used');
  });
});

describe('Platform and eBay condition mapping', () => {
  test('Like New maps correctly per platform', () => {
    assert.equal(resolvePlatformCondition('reverb', 'Like New'), 'Excellent');
    assert.equal(resolvePlatformCondition('mercari', 'Like New'), 'Like new');
    assert.equal(resolvePlatformCondition('facebook', 'Like New'), 'Used - Like New');
    assert.equal(resolvePlatformCondition('whatnot', 'Like New'), 'Near Mint or Better');
  });

  test('Authentic Used maps to Good variants and eBay Used', () => {
    assert.equal(resolvePlatformCondition('reverb', 'Authentic Used / Game-Used'), 'Good');
    assert.equal(resolvePlatformCondition('facebook', 'Authentic Used / Game-Used'), 'Used - Good');
    assert.equal(resolveEbayConditionId(null, 'Authentic Used / Game-Used'), '3000');
    assert.equal(resolveEbayConditionId(null, 'Like New'), '2750');
    assert.equal(resolveEbayConditionId(null, 'New / Unopened'), '1000');
  });
});

describe('Intake endpoints auto-fill Pristine condition', () => {
  let db;
  let cookie;
  const userId = 'usr-pristine-cond';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'pristine-cond@techtrekgt.test', 'hash', 'Tester', 'user', 0);
    const token = await createToken({ userId, email: 'pristine-cond@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('POST /api/invoices fills Like New and vendor for Pristine invoices', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoice_ref: '5200001',
        description: 'Pristine Auction - Invoice #5200001',
        items: [
          { item_name: 'Signed Jersey', unit_price: 20 },
          { item_name: 'Game-Used Signed Baseball', unit_price: 30 }
        ]
      })
    });
    const res = await invoicesPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 201);
    const rows = db._raw.prepare('SELECT item_name, item_condition, source_vendor FROM auction_items WHERE user_id = ? ORDER BY unit_price').all(userId);
    assert.equal(rows[0].item_condition, 'Like New');
    assert.equal(rows[0].source_vendor, 'Pristine Auction');
    assert.equal(rows[1].item_condition, 'Authentic Used / Game-Used');
  });

  test('POST /api/import/batch fills Like New for Pristine and keeps explicit conditions', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoices: [{ id: 'inv-pc-1', invoice_ref: '5200002', description: 'Pristine Auction - Invoice #5200002' }],
        items: [
          { id: 'item-pc-1', invoice_id: 'inv-pc-1', item_name: 'Signed Photo', unit_price: 10, true_total_cost: 10 },
          { id: 'item-pc-2', invoice_id: 'inv-pc-1', item_name: 'Signed Helmet', unit_price: 10, true_total_cost: 10, item_condition: 'Excellent' }
        ]
      })
    });
    const res = await batchImportPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 200);
    const a = db._raw.prepare('SELECT item_condition, source_vendor FROM auction_items WHERE id = ?').get('item-pc-1');
    const b = db._raw.prepare('SELECT item_condition FROM auction_items WHERE id = ?').get('item-pc-2');
    assert.equal(a.item_condition, 'Like New');
    assert.equal(a.source_vendor, 'Pristine Auction');
    assert.equal(b.item_condition, 'Excellent');
  });
});
