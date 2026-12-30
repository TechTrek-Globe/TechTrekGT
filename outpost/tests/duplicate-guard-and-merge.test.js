import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestPost as amazonImportPost } from '../functions/api/import/amazon.js';
import { onRequestPost as mergeDuplicatePost } from '../functions/api/items/merge-duplicate.js';
import { createToken } from '../functions/utils/auth.js';
import { hashSecret } from '../functions/utils/apiIntegrations.js';
import {
  normalizeTitleKey,
  normalizeSourceKey,
  titlesMatch,
  isDuplicateBlockingStatus,
  findDuplicateInventoryMatch
} from '../functions/utils/duplicateGuard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const USER_ID = 'usr-dupguard-1';
const USER_EMAIL = 'dupguard@test.com';
const API_SECRET = 'op_sec_test_dupguard_token_xyz';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);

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
          return db.prepare(sql).get(...boundParams) || null;
        },
        async all() {
          return { results: db.prepare(sql).all(...boundParams) };
        },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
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

function makeReq(url, { method = 'POST', cookie = '', headers = {}, body = undefined } = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('Duplicate inventory guard (import paths)', () => {
  let mockDb;
  let env;
  let cookie;

  beforeEach(async () => {
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified)
      VALUES (?, ?, 'hash', 'Dup Guard User', 'active', 1)
    `).run(USER_ID, USER_EMAIL);
    const secretHash = await hashSecret(API_SECRET);
    mockDb._raw.prepare(`
      INSERT INTO api_integrations (id, user_id, label, secret_hash, created_at)
      VALUES ('int-dupguard-1', ?, 'VineScout Chrome Extension', ?, datetime('now'))
    `).run(USER_ID, secretHash);
    mockDb._raw.prepare(`
      INSERT INTO auction_platforms (id, user_id, name, fee_pct, flat_fee, is_default)
      VALUES ('plat-dupguard-1', ?, 'eBay', 0.1325, 0.40, 1)
    `).run(USER_ID);
    const token = await createToken({ userId: USER_ID, email: USER_EMAIL }, TEST_JWT_SECRET);
    cookie = `auth_token=${token}`;
    env = { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET };
  });

  async function importAmazon(body) {
    const res = await amazonImportPost({
      request: new Request('https://techtrekgt.com/outpost/api/import/amazon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VineScout-Auth': API_SECRET },
        body: JSON.stringify(body)
      }),
      env
    });
    return { status: res.status, body: await res.json() };
  }

  test('normalizers: title and source keys normalize consistently', () => {
    assert.equal(normalizeTitleKey('  The Simpsons: Bart  Skateboard!! '), 'the simpsons bart skateboard');
    assert.equal(normalizeSourceKey('VineScout'), 'amazon_vinescout');
    assert.equal(normalizeSourceKey('amazon-url'), 'amazon_url');
    assert.equal(titlesMatch('Simpsons Bart Skateboard Deck', 'simpsons  bart skateboard deck!'), true);
    assert.equal(titlesMatch('Simpsons Bart Skateboard', 'Simpsons Homer Mug'), false);
    assert.equal(isDuplicateBlockingStatus('Sold'), true);
    assert.equal(isDuplicateBlockingStatus('Listed'), true);
    assert.equal(isDuplicateBlockingStatus('Available'), false);
  });

  test('Sold duplicate match by ASIN blocks creation, audits duplicate_blocked with both SKUs, and creates no new item', async () => {
    const first = await importAmazon({
      asin: 'B0SOLDGUARD1',
      title: 'Sold Duplicate Widget',
      order_id: '111-1111111-1111111',
      vine_value: 30,
      tax_cost: 2
    });
    assert.equal(first.status, 201);
    mockDb._raw.prepare("UPDATE auction_items SET status = 'Sold' WHERE id = ?").run(first.body.item_id);

    const before = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c;
    const second = await importAmazon({
      asin: 'B0SOLDGUARD1',
      title: 'Sold Duplicate Widget',
      order_id: '111-2222222-2222222',
      vine_value: 30,
      tax_cost: 2
    });
    const after = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c;

    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'duplicate_blocked');
    assert.equal(second.body.duplicate_blocked.matched_by, 'asin');
    assert.equal(second.body.duplicate_blocked.existing_sku, first.body.sku);
    assert.ok(second.body.duplicate_blocked.attempted_sku, 'attempted SKU must be reported');
    assert.notEqual(second.body.duplicate_blocked.attempted_sku, first.body.sku);
    assert.equal(second.body.duplicate_blocked.requires_add_another_unit, true);
    assert.equal(after, before, 'no new inventory row may be created for a Sold duplicate');

    const auditRows = mockDb._raw.prepare("SELECT * FROM sync_audit WHERE operation = 'duplicate_blocked'").all();
    assert.equal(auditRows.length, 1);
    const auditText = JSON.stringify(auditRows[0]);
    assert.ok(auditText.includes(first.body.sku), 'audit must name existing SKU');
    assert.ok(auditText.includes(second.body.duplicate_blocked.attempted_sku), 'audit must name attempted SKU');
    assert.equal(auditRows[0].direction, 'local_only');
    assert.equal(auditRows[0].result, 'conflict');
  });

  test('Listed duplicate match by normalized title + source blocks creation', async () => {
    const first = await importAmazon({
      asin: 'B0LISTGUARD1',
      title: 'Simpsons Bart Skateboard Deck',
      vine_value: 42,
      tax_cost: 3
    });
    assert.equal(first.status, 201);
    mockDb._raw.prepare("UPDATE auction_items SET status = 'Listed' WHERE id = ?").run(first.body.item_id);

    const second = await importAmazon({
      asin: 'B0DIFFERENT2',
      title: 'The Simpsons: Bart Skateboard Deck!!',
      vine_value: 42,
      tax_cost: 3
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.duplicate_blocked.matched_by, 'title_source');
    assert.equal(second.body.duplicate_blocked.existing_sku, first.body.sku);
  });

  test('order_id match on a Sold item blocks with audit instead of the legacy 400', async () => {
    const first = await importAmazon({
      asin: 'B0ORDERGUARD',
      title: 'Order Guard Product',
      order_id: '111-3333333-3333333',
      vine_value: 20,
      tax_cost: 1
    });
    mockDb._raw.prepare("UPDATE auction_items SET status = 'Sold' WHERE id = ?").run(first.body.item_id);

    const second = await importAmazon({
      asin: 'B0ORDERGUARD',
      title: 'Order Guard Product',
      order_id: '111-3333333-3333333',
      vine_value: 20,
      tax_cost: 1
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.duplicate_blocked.matched_by, 'order_id');
    const auditRows = mockDb._raw.prepare("SELECT * FROM sync_audit WHERE operation = 'duplicate_blocked'").all();
    assert.equal(auditRows.length, 1);
  });

  test('Available duplicate re-import links the existing row and creates 0 new items', async () => {
    const first = await importAmazon({
      asin: 'B0REIMPORT1',
      title: 'Raven Re-import Source Item',
      order_id: '111-4444444-4444444',
      vine_value: 25,
      tax_cost: 2
    });
    assert.equal(first.status, 201);

    const before = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c;
    const reimport = await importAmazon({
      asin: 'B0REIMPORT1',
      title: 'Raven Re-import Source Item',
      order_id: '111-4444444-4444444',
      vine_value: 25,
      tax_cost: 2
    });
    const after = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c;

    assert.equal(reimport.status, 200);
    assert.equal(reimport.body.is_existing, true);
    assert.equal(reimport.body.item_id, first.body.item_id);
    assert.equal(after, before, 're-import creates 0 new items');
  });

  test('add_another_unit is required to create a true second unit for a shared ASIN', async () => {
    const first = await importAmazon({
      asin: 'B0SECONDUNIT',
      title: 'Second Unit Candidate',
      order_id: '111-5555555-5555555',
      vine_value: 15,
      tax_cost: 1
    });
    assert.equal(first.status, 201);

    const flagged = await importAmazon({
      asin: 'B0SECONDUNIT',
      title: 'Second Unit Candidate',
      order_id: '111-6666666-6666666',
      add_another_unit: true,
      vine_value: 15,
      tax_cost: 1
    });
    assert.equal(flagged.status, 201);
    assert.notEqual(flagged.body.item_id, first.body.item_id);
    assert.notEqual(flagged.body.sku, first.body.sku);
  });

  test('findDuplicateInventoryMatch returns null when nothing matches', async () => {
    const foundNone = await findDuplicateInventoryMatch(mockDb, USER_ID, { asin: 'B0NOMATCH00', title: 'Nothing Here' });
    assert.equal(foundNone.match, null);
  });
});

describe('Duplicate merge cleanup tool (preview-token gated)', () => {
  let mockDb;
  let env;
  let cookie;

  beforeEach(async () => {
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified)
      VALUES (?, ?, 'hash', 'Merge User', 'active', 1)
    `).run(USER_ID, USER_EMAIL);
    const token = await createToken({ userId: USER_ID, email: USER_EMAIL }, TEST_JWT_SECRET);
    cookie = `auth_token=${token}`;
    env = { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET };

    mockDb._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired)
      VALUES ('inv-ywgk', ?, 'AMAZON-RAVEN-YWGK', 'Duplicate import', 0, 0, 0, 0, '2026-12-22')
    `).run(USER_ID);
    mockDb._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, discount, shipping, tax, date_acquired)
      VALUES ('inv-3z88', ?, 'AMAZON-RAVEN-3Z88', 'Original import', 0, 0, 0, 0, '2026-08-20')
    `).run(USER_ID);
    mockDb._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, status, sku, date_acquired, attributes, notes)
      VALUES ('item-ywgk', ?, 'inv-ywgk', 'Simpsons Bart Skateboard', 'Available', 'OP-261222-YWGK', '2026-12-22', ?, 'Duplicate row')
    `).run(USER_ID, JSON.stringify({ source: 'amazon_vinescout', asin: 'B0YWGK00001', image_urls: ['https://img/2.jpg'] }));
    mockDb._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, status, sku, date_acquired, attributes, notes, asin)
      VALUES ('item-3z88', ?, 'inv-3z88', 'Simpsons Bart Skateboard', 'Sold', 'OP-260820-3Z88', '2026-08-20', ?, 'Original row', 'B0YWGK00001')
    `).run(USER_ID, JSON.stringify({ source: 'amazon_vinescout', image_urls: ['https://img/1.jpg'] }));
    mockDb._raw.prepare(`
      INSERT INTO auction_sales (id, user_id, item_id, sale_date, platform, gross_sale_price, actual_shipping_cost, platform_fee_pct, platform_flat_fee)
      VALUES ('sale-3z88', ?, 'item-3z88', '2026-08-25', 'eBay', 75.00, 6.00, 0.1325, 0.40)
    `).run(USER_ID);
  });

  function postMerge(body) {
    return mergeDuplicatePost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/merge-duplicate', { cookie, body }),
      env
    });
  }

  test('preview returns diff + token without mutating anything', async () => {
    const res = await postMerge({ mode: 'preview', duplicate_item_id: 'item-ywgk', target_item_id: 'item-3z88' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.preview_token);
    assert.equal(body.duplicate.sku, 'OP-261222-YWGK');
    assert.equal(body.target.sku, 'OP-260820-3Z88');
    assert.deepEqual(body.preserved_sales.map(s => s.sale_date), ['2026-08-25']);
    assert.deepEqual(body.diff.merged_photos, ['https://img/1.jpg', 'https://img/2.jpg']);
    assert.equal(body.would_delete_duplicate, true);
    assert.equal(mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c, 2);
  });

  test('apply without preview_token is rejected and mutates nothing', async () => {
    const res = await postMerge({ mode: 'apply', duplicate_item_id: 'item-ywgk', target_item_id: 'item-3z88' });
    assert.equal(res.status, 400);
    assert.equal(mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c, 2);
  });

  test('apply with token merges fills, preserves the Aug 25 sale, deletes the empty duplicate, audits duplicate_merged', async () => {
    const previewRes = await postMerge({ mode: 'preview', duplicate_item_id: 'item-ywgk', target_item_id: 'item-3z88' });
    const preview = await previewRes.json();

    const applyRes = await postMerge({
      mode: 'apply',
      duplicate_item_id: 'item-ywgk',
      target_item_id: 'item-3z88',
      preview_token: preview.preview_token
    });
    assert.equal(applyRes.status, 200);
    const applied = await applyRes.json();
    assert.equal(applied.merged.duplicate_deleted, true);
    assert.equal(applied.merged.target_sku, 'OP-260820-3Z88');
    assert.equal(applied.zero_ebay_writes, true);

    const rows = mockDb._raw.prepare('SELECT id, status, attributes FROM auction_items WHERE user_id = ?').all(USER_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'item-3z88');
    assert.equal(rows[0].status, 'Sold');
    const mergedAttrs = JSON.parse(rows[0].attributes);
    assert.deepEqual(mergedAttrs.image_urls, ['https://img/1.jpg', 'https://img/2.jpg']);

    const sales = mockDb._raw.prepare('SELECT * FROM auction_sales WHERE user_id = ?').all(USER_ID);
    assert.equal(sales.length, 1);
    assert.equal(sales[0].item_id, 'item-3z88');
    assert.equal(sales[0].sale_date, '2026-08-25');

    const invoices = mockDb._raw.prepare('SELECT id FROM auction_invoices WHERE user_id = ? ORDER BY id').all(USER_ID);
    assert.deepEqual(invoices.map(i => i.id), ['inv-3z88']);

    const auditRows = mockDb._raw.prepare("SELECT * FROM sync_audit WHERE operation = 'duplicate_merged'").all();
    assert.equal(auditRows.length, 1);
    const auditText = JSON.stringify(auditRows[0]);
    assert.ok(auditText.includes('OP-261222-YWGK'));
    assert.ok(auditText.includes('OP-260820-3Z88'));
    assert.equal(auditRows[0].direction, 'local_only');
  });

  test('duplicate that still has a sale is blocked with 409 and the sale never moves', async () => {
    mockDb._raw.prepare(`
      INSERT INTO auction_sales (id, user_id, item_id, sale_date, platform, gross_sale_price, actual_shipping_cost, platform_fee_pct, platform_flat_fee)
      VALUES ('sale-ywgk', ?, 'item-ywgk', '2026-12-24', 'eBay', 50.00, 5.00, 0.1325, 0.40)
    `).run(USER_ID);
    const res = await postMerge({ mode: 'preview', duplicate_item_id: 'item-ywgk', target_item_id: 'item-3z88' });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /sale record/);
    const sales = mockDb._raw.prepare('SELECT item_id FROM auction_sales WHERE user_id = ? ORDER BY id').all(USER_ID);
    assert.deepEqual(sales.map(s => s.item_id), ['item-3z88', 'item-ywgk']);
  });

  test('stale token after item mutation is rejected (STALE_PREVIEW)', async () => {
    const previewRes = await postMerge({ mode: 'preview', duplicate_item_id: 'item-ywgk', target_item_id: 'item-3z88' });
    const preview = await previewRes.json();
    mockDb._raw.prepare("UPDATE auction_items SET notes = 'changed after preview' WHERE id = 'item-3z88'").run();
    const applyRes = await postMerge({
      mode: 'apply',
      duplicate_item_id: 'item-ywgk',
      target_item_id: 'item-3z88',
      preview_token: preview.preview_token
    });
    assert.equal(applyRes.status, 409);
    assert.equal(mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_items WHERE user_id = ?').get(USER_ID).c, 2);
  });
});

