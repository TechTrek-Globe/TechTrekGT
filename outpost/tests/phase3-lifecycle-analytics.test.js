import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as suppliesGet, onRequestPost as suppliesPost } from '../functions/api/supplies/index.js';
import { onRequestPut as supplyPut, onRequestDelete as supplyDelete } from '../functions/api/supplies/[id].js';
import { onRequestGet as taxGet } from '../functions/api/reports/tax.js';
import { onRequestGet as platGet, onRequestPost as platPost, onRequestDelete as platDelete } from '../functions/api/items/[id]/platform-listings.js';
import { onRequestGet as dashboardGet } from '../functions/api/dashboard.js';
import { onRequestGet as salesGet, onRequestPost as salesPost } from '../functions/api/sales/index.js';
import { onRequestDelete as saleDelete } from '../functions/api/sales/[id].js';
import { computeItemProration, reprorateBatch, markItemSold } from '../functions/utils/auction.js';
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
      let args = [];
      const stmtObj = {
        bind(...b) { args = b; return stmtObj; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() {
          const info = db.prepare(sql).run(...args);
          return { success: true, meta: { changes: info.changes } };
        }
      };
      return stmtObj;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        const res = await s.all().catch(async () => await s.run());
        out.push(res);
      }
      return out;
    }
  };
}

describe('Phase 3: Cost Basis, Supplies, Cross-Platform Listings, Attribution & Returns', () => {
  let db;
  let cookie;
  const userId = 'usr-p3-test';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'p3@techtrekgt.test', 'hash', 'Phase3Tester', 'user', 0);
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, shipping, tax, buyers_premium) VALUES ('inv-p3', ?, '5500001', 100, 10, 8, 15)`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, authenticator, source_vendor, status, unit_price, true_total_cost, current_list_price, date_listed, created_at, updated_at) VALUES ('item-p3-1', ?, 'inv-p3', 'Signed Jersey', 'Jersey', 'JSA', 'Pristine Auction', 'Listed', 100, 133, 220, '2026-08-01', datetime('now'), datetime('now'))`).run(userId);

    const token = await createToken({ userId, email: 'p3@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('computeItemProration and reprorateBatch include buyers_premium and preserve addon_cost', () => {
    const inv = { base_total: 100, discount: 0, shipping: 10, tax: 5, buyers_premium: 15 };
    const single = computeItemProration({ unit_price: 100, addon_cost: 20 }, inv, 1);
    assert.equal(single.prorated_buyers_premium, 15);
    assert.equal(single.true_total_cost, 150);

    const batch = reprorateBatch(
      [{ id: 'a', unit_price: 60, addon_cost: 10 }, { id: 'b', unit_price: 40, addon_cost: 0 }],
      inv
    );
    assert.equal(batch[0].prorated_buyers_premium + batch[1].prorated_buyers_premium, 15);
    assert.equal(batch[0].true_total_cost, 60 + 6 + 3 + 9 + 10);
  });

  test('Supplies CRUD feeds Schedule C Line 22 in /api/reports/tax', async () => {
    const postReq = new Request('https://techtrekgt.com/outpost/api/supplies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: '10x13 Poly Mailers', category: 'Poly Mailers', purchase_date: '2026-09-01', cost: 24.50, quantity: 100 })
    });
    const postRes = await suppliesPost({ request: postReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(postRes.status, 201);
    const created = await postRes.json();
    assert.equal(created.supply.unit_cost, 0.25);

    const getRes = await suppliesGet({ request: new Request('https://techtrekgt.com/outpost/api/supplies?year=2026', { headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET } });
    const getBody = await getRes.json();
    assert.equal(getBody.summary.total_cost, 24.5);

    const taxRes = await taxGet({ request: new Request('https://techtrekgt.com/outpost/api/reports/tax?year=2026', { headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET } });
    const taxBody = await taxRes.json();
    assert.equal(taxBody.scheduleC.line22_supplies, 24.5);

    const putReq = new Request(`https://techtrekgt.com/outpost/api/supplies/${created.supply.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ cost: 30, quantity: 100 })
    });
    const putRes = await supplyPut({ request: putReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(putRes.status, 200);

    const delRes = await supplyDelete({ request: new Request(`https://techtrekgt.com/outpost/api/supplies/${created.supply.id}`, { method: 'DELETE', headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(delRes.status, 200);
  });

  test('Platform listings CRUD and markItemSold transitions other active channels to Needs Delist', async () => {
    const postRes = await platPost({
      request: new Request('https://techtrekgt.com/outpost/api/items/item-p3-1/platform-listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ platform_name: 'Mercari', external_listing_id: 'm12345', listing_url: 'https://www.mercari.com/us/item/m12345/', status: 'Listed' })
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: 'item-p3-1' }
    });
    assert.equal(postRes.status, 200);

    const itemRow = db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-p3-1');
    await markItemSold({ DB: db }, userId, itemRow, { sale_date: '2026-09-10', platform: 'eBay', gross_sale_price: 210 });

    const listRes = await platGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/item-p3-1/platform-listings', { headers: { Cookie: cookie } }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: 'item-p3-1' }
    });
    const listBody = await listRes.json();
    assert.equal(listBody.listings[0].status, 'Needs Delist');

    const delRes = await platDelete({
      request: new Request('https://techtrekgt.com/outpost/api/items/item-p3-1/platform-listings?platform_name=Mercari', { method: 'DELETE', headers: { Cookie: cookie } }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: 'item-p3-1' }
    });
    assert.equal(delRes.status, 200);
  });

  test('Dashboard attribution, sales filters, and buyer return mode work cleanly', async () => {
    const saleRes = await salesPost({
      request: new Request('https://techtrekgt.com/outpost/api/sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: 'item-p3-1', sale_date: '2026-09-15', platform: 'eBay', gross_sale_price: 220, actual_shipping_cost: 12 })
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    assert.equal(saleRes.status, 201);
    const saleBody = await saleRes.json();

    const dashRes = await dashboardGet({ request: new Request('https://techtrekgt.com/outpost/api/dashboard', { headers: { Cookie: cookie } }), env: { DB: db, JWT_SECRET: SECRET } });
    const dashBody = await dashRes.json();
    assert.equal(dashBody.attribution.by_category[0].label, 'Jersey');
    assert.equal(dashBody.attribution.by_authenticator[0].label, 'JSA');
    assert.equal(dashBody.attribution.by_source_vendor[0].label, 'Pristine Auction');

    const filteredRes = await salesGet({
      request: new Request('https://techtrekgt.com/outpost/api/sales?from=2026-09-01&to=2026-09-30&exclude_vine=1', { headers: { Cookie: cookie } }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const filteredBody = await filteredRes.json();
    assert.equal(filteredBody.sales.length, 1);

    const retRes = await saleDelete({
      request: new Request(`https://techtrekgt.com/outpost/api/sales/${saleBody.sale.id}?mode=return&target_status=Returned&shipping_loss=8.50&confirm=true`, {
        method: 'DELETE',
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    assert.equal(retRes.status, 200);
    const updatedItem = db._raw.prepare('SELECT status, addon_cost, true_total_cost FROM auction_items WHERE id = ?').get('item-p3-1');
    assert.equal(updatedItem.status, 'Returned');
    assert.equal(updatedItem.addon_cost, 8.5);
    assert.equal(updatedItem.true_total_cost, 141.5);
  });
});
