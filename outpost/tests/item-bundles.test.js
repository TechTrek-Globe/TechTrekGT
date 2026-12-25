import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as itemGet, onRequestPut as itemPut } from '../functions/api/items/[id].js';
import { onRequestGet as enrichedGet } from '../functions/api/items/enriched.js';
import { onRequestGet as repriceCandidatesGet } from '../functions/api/items/reprice-candidates.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import { onRequestPost as salesPost } from '../functions/api/sales/index.js';
import { onRequestDelete as saleDelete } from '../functions/api/sales/[id].js';
import { reconcileAndSaveEbaySale } from '../functions/api/ebay/tokenHelper.js';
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
      let bound = [];
      return {
        bind(...args) { bound = args; return this; },
        async first() { return db.prepare(sql).get(...bound) || null; },
        async all() { return { results: db.prepare(sql).all(...bound) }; },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        out.push(await s.all().catch(async () => s.run()));
      }
      return out;
    }
  };
}

describe('Non-Destructive Item Bundling (bundle_parent_id)', () => {
  let db;
  let cookie;
  const userId = 'usr-bundle-test';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'bundle@techtrekgt.test', 'hash', 'BundleTester', 'user', 0);
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-b1', ?, '5400001')`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost, current_list_price, ebay_listing_id, date_listed, created_at, updated_at) VALUES ('item-lead-1', ?, 'inv-b1', 'Signed Bat', 'Bat', 'Listed', 60, 70, 129.99, '336999000111', '2026-09-01', datetime('now'), datetime('now'))`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost, created_at, updated_at) VALUES ('item-child-1', ?, 'inv-b1', 'Signed Baseball', 'Baseball', 'Available', 10, 15, datetime('now'), datetime('now'))`).run(userId);

    const token = await createToken({ userId, email: 'bundle@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('ties child to lead, computes combined cost, blocks self-link, and splits cleanly', async () => {
    const selfReq = new Request('https://techtrekgt.com/outpost/api/items/item-lead-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bundle_parent_id: 'item-lead-1' })
    });
    const selfRes = await itemPut({ request: selfReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-lead-1' } });
    assert.equal(selfRes.status, 400);

    const tieReq = new Request('https://techtrekgt.com/outpost/api/items/item-child-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bundle_parent_id: 'item-lead-1' })
    });
    const tieRes = await itemPut({ request: tieReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-child-1' } });
    assert.equal(tieRes.status, 200);

    const childRow = db._raw.prepare('SELECT status, bundle_parent_id FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(childRow.bundle_parent_id, 'item-lead-1');
    assert.equal(childRow.status, 'Listed');

    const getRes = await itemGet({ request: new Request('https://techtrekgt.com/outpost/api/items/item-lead-1', { headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-lead-1' } });
    const getData = await getRes.json();
    assert.equal(getData.item.bundle_children.length, 1);
    assert.equal(getData.item.bundle_landed_cost, 85);

    const enrichedRes = await enrichedGet({ request: new Request('https://techtrekgt.com/outpost/api/items/enriched', { headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET } });
    const enrichedData = await enrichedRes.json();
    const leadEnriched = enrichedData.items.find(x => x.id === 'item-lead-1');
    const childEnriched = enrichedData.items.find(x => x.id === 'item-child-1');
    assert.equal(leadEnriched.bundle_landed_cost, 85);
    assert.equal(childEnriched.bundle_parent.id, 'item-lead-1');

    // Split child back out
    const splitReq = new Request('https://techtrekgt.com/outpost/api/items/item-child-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bundle_parent_id: null })
    });
    const splitRes = await itemPut({ request: splitReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-child-1' } });
    assert.equal(splitRes.status, 200);
    const afterSplit = db._raw.prepare('SELECT status, bundle_parent_id FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(afterSplit.bundle_parent_id, null);
    assert.equal(afterSplit.status, 'Available');
  });

  test('selling lead item combines COGS, marks child Sold, and sale deletion reverts both', async () => {
    db._raw.prepare(`UPDATE auction_items SET bundle_parent_id = 'item-lead-1', status = 'Listed' WHERE id = 'item-child-1'`).run();

    const saleReq = new Request('https://techtrekgt.com/outpost/api/sales', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        item_id: 'item-lead-1',
        sale_date: '2026-09-15',
        platform: 'eBay',
        gross_sale_price: 130,
        actual_shipping_cost: 12
      })
    });
    const saleRes = await salesPost({ request: saleReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(saleRes.status, 201);
    const saleBody = await saleRes.json();
    const savedSaleRow = db._raw.prepare('SELECT true_total_cost FROM auction_sales WHERE id = ?').get(saleBody.sale.id);
    assert.equal(savedSaleRow.true_total_cost, 85);

    const childSold = db._raw.prepare('SELECT status, actual_sell_price FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(childSold.status, 'Sold');
    assert.equal(childSold.actual_sell_price, 0);

    const delReq = new Request(`https://techtrekgt.com/outpost/api/sales/${saleBody.sale.id}?confirm=true`, {
      method: 'DELETE',
      headers: { Cookie: cookie }
    });
    const delRes = await saleDelete({ request: delReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: saleBody.sale.id } });
    assert.equal(delRes.status, 200);

    const childReverted = db._raw.prepare('SELECT status FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(childReverted.status, 'Listed');
  });

  test('saving a tied child with the lead eBay listing id does not collide', async () => {
    db._raw.prepare(`UPDATE auction_items SET bundle_parent_id = 'item-lead-1', status = 'Listed' WHERE id = 'item-child-1'`).run();
    const req = new Request('https://techtrekgt.com/outpost/api/items/item-child-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ebay_listing_id: '336999000111', status: 'Listed' })
    });
    const res = await itemPut({ request: req, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-child-1' } });
    assert.equal(res.status, 200);
    const row = db._raw.prepare('SELECT ebay_listing_id, bundle_parent_id FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(row.bundle_parent_id, 'item-lead-1');
    assert.equal(row.ebay_listing_id, null);
  });

  test('PUT /api/items/:id status=Sold combines bundle children COGS', async () => {
    db._raw.prepare(`UPDATE auction_items SET bundle_parent_id = 'item-lead-1', status = 'Listed' WHERE id = 'item-child-1'`).run();

    const putReq = new Request('https://techtrekgt.com/outpost/api/items/item-lead-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'Sold', actual_sell_price: 120, date_sold: '2026-09-20' })
    });
    const putRes = await itemPut({ request: putReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-lead-1' } });
    assert.equal(putRes.status, 200);

    const saleRow = db._raw.prepare('SELECT true_total_cost FROM auction_sales WHERE item_id = ?').get('item-lead-1');
    assert.equal(saleRow.true_total_cost, 85);
    const childSold = db._raw.prepare('SELECT status, actual_sell_price FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(childSold.status, 'Sold');
    assert.equal(childSold.actual_sell_price, 0);
  });

  test('reconcileAndSaveEbaySale combines bundle children COGS and marks child Sold', async () => {
    db._raw.prepare(`UPDATE auction_items SET bundle_parent_id = 'item-lead-1', status = 'Listed' WHERE id = 'item-child-1'`).run();
    const leadItem = db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-lead-1');

    await reconcileAndSaveEbaySale(
      { DB: db },
      userId,
      leadItem,
      { orderId: 'ORD-BUNDLE-1', saleDate: '2026-09-21', lineItemCost: 140, deliveryCost: 0 },
      { finances_available: false }
    );
    const saleRow = db._raw.prepare('SELECT true_total_cost FROM auction_sales WHERE item_id = ?').get('item-lead-1');
    assert.equal(saleRow.true_total_cost, 85);

    const childSold = db._raw.prepare('SELECT status, actual_sell_price FROM auction_items WHERE id = ?').get('item-child-1');
    assert.equal(childSold.status, 'Sold');
    assert.equal(childSold.actual_sell_price, 0);
  });

  test('reprice-candidates excludes tied children and reprice-apply rejects them and uses combined floor', async () => {
    db._raw.prepare(`UPDATE auction_items SET bundle_parent_id = 'item-lead-1', status = 'Listed', date_listed = '2026-06-01' WHERE id = 'item-child-1'`).run();
    db._raw.prepare(`UPDATE auction_items SET current_list_price = 120, date_listed = '2026-06-01', platform_fee_pct = 0.1325, platform_flat_fee = 0.30, est_shipping_cost = 6.95 WHERE id = 'item-lead-1'`).run();

    const candReq = new Request('https://techtrekgt.com/outpost/api/items/reprice-candidates', { headers: { Cookie: cookie } });
    const candRes = await repriceCandidatesGet({ request: candReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(candRes.status, 200);
    const candBody = await candRes.json();
    assert.equal(candBody.candidates.some(c => c.item_id === 'item-child-1'), false);
    const leadCand = candBody.candidates.find(c => c.item_id === 'item-lead-1');
    assert.ok(leadCand);
    assert.ok(leadCand.break_even_floor > 95);

    const applyReq = new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        items: [
          { id: 'item-child-1', suggested_price: 50 },
          { id: 'item-lead-1', suggested_price: 80 }
        ]
      })
    });
    const applyRes = await repriceApplyPost({ request: applyReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    const childResult = applyBody.results.find(r => r.id === 'item-child-1');
    const leadResult = applyBody.results.find(r => r.id === 'item-lead-1');
    assert.equal(childResult.success, false);
    assert.equal(leadResult.success, true);
    assert.ok(leadResult.new_price >= leadCand.break_even_floor);
  });
});
