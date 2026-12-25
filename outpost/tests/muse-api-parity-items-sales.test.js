import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-muse-parity-jwt-secret-32-bytes!';
const TEST_MUSE_KEY = 'muse-parity-test-key-secret-value';
const TEST_USER_ID = 'usr-muse-owner-1';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') results.push(await stmt.all());
        else if (typeof stmt.run === 'function') results.push(await stmt.run());
      }
      return results;
    },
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
    }
  };
}

describe('Muse API Parity: Items CRUD/Duplicate, Sales Upsert/PUT, Strict 400, Destructive Guards & Version Headers', () => {
  let db;
  let env;

  beforeEach(() => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version, is_admin)
      VALUES (?, 'owner@techtrekgt.com', 'hash', 'Owner', 'Active', 1, 1)
    `).run(TEST_USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_platforms (id, user_id, name, fee_pct, flat_fee, is_default)
      VALUES ('plat-ebay', ?, 'eBay', 0.136, 0.30, 1)
    `).run(TEST_USER_ID);
    env = {
      DB: db,
      JWT_SECRET: TEST_JWT_SECRET,
      MUSE_API_KEY: TEST_MUSE_KEY,
      MUSE_OWNER_USER_ID: TEST_USER_ID
    };
  });

  const museHeaders = (extra = {}) => ({
    'X-Muse-Api-Key': TEST_MUSE_KEY,
    'Content-Type': 'application/json',
    ...extra
  });

  it('Gap 12 (Adjustment 1): emits X-Outpost-Api-Version: 1 on /v1 and X-Outpost-Api-Alias: legacy on legacy paths', async () => {
    const v1Res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/version'), env);
    assert.equal(v1Res.status, 200);
    assert.equal(v1Res.headers.get('X-Outpost-Api-Version'), '1');
    assert.equal(v1Res.headers.get('X-Outpost-Api-Alias'), null);

    const legacyRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/version'), env);
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.headers.get('X-Outpost-Api-Version'), '1');
    assert.equal(legacyRes.headers.get('X-Outpost-Api-Alias'), 'legacy');

    const unauthV1 = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items'), env);
    assert.equal(unauthV1.status, 401);
    assert.equal(unauthV1.headers.get('X-Outpost-Api-Version'), '1');
    assert.equal(unauthV1.headers.get('X-Outpost-Api-Alias'), null);

    const adminWithKey = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/admin/stats', {
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
    }), env);
    assert.equal(adminWithKey.status, 401);
    assert.equal(adminWithKey.headers.get('X-Outpost-Api-Version'), '1');
  });

  it('Gap 1 & 3: POST /v1/items, PUT /v1/items/:id with attribute audit, POST /v1/items/:id/duplicate + POST /v1/sales (Topps unit 2)', async () => {
    // 1. Create first Topps Super Box item
    const createRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_name: '2026 Topps Series 1 Super Box (Costco)',
        category: 'Sealed Wax / Box',
        unit_price: 39.99,
        source: 'Costco',
        date_acquired: '2026-07-10',
        notes: 'Unit 1'
      })
    }), env);
    assert.equal(createRes.status, 201);
    const createBody = await createRes.json();
    assert.ok(createBody.item?.id);
    assert.ok(createBody.item?.sku?.startsWith('OP-'));
    assert.ok(createBody.operation_id);

    // 2. PUT /v1/items/:id with source, date_acquired, asin, notes + strict 400 on unknown field
    const badPutRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${createBody.item.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({ bogus_field_xyz: 123 })
    }), env);
    assert.equal(badPutRes.status, 400);
    const badPutBody = await badPutRes.json();
    assert.ok(badPutBody.error.includes('bogus_field_xyz'));

    const putRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${createBody.item.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({
        source: 'Costco Warehouse',
        date_acquired: '2026-07-12',
        asin: 'B0TOPPS2026',
        notes: 'Updated notes'
      })
    }), env);
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.ok(putBody.operation_id);

    const auditRows = db._raw.prepare(
      'SELECT * FROM sync_audit WHERE item_id = ? ORDER BY created_at ASC'
    ).all(createBody.item.id);
    assert.ok(auditRows.length >= 2);
    assert.ok(auditRows.every(r => Boolean(r.operation_id)));

    // 3. Duplicate for second Topps unit + record sale (24-14938-62726, $61.99, Jul 26)
    const dupRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${createBody.item.id}/duplicate`, {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({ notes: 'Unit 2' })
    }), env);
    assert.equal(dupRes.status, 201);
    const dupBody = await dupRes.json();
    assert.notEqual(dupBody.item.id, createBody.item.id);
    assert.notEqual(dupBody.item.sku, createBody.item.sku);

    const saleRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_id: dupBody.item.id,
        sale_date: '2026-07-26',
        platform: 'eBay',
        gross_sale_price: 61.99,
        buyer_shipping_paid: 5.99,
        actual_shipping_cost: 6.10,
        promoted_listing_fee: 1.25,
        ebay_order_id: '24-14938-62726',
        ebay_order_id_source: 'manual'
      })
    }), env);
    assert.equal(saleRes.status, 201);
    const saleBody = await saleRes.json();
    assert.equal(saleBody.sale.ebay_order_id, '24-14938-62726');
    assert.equal(saleBody.sale.gross_sale_price, 61.99);

    // 4. Gap 2: POST /v1/sales upsert merges omitted fields instead of wiping to 0
    const upsertRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_id: dupBody.item.id,
        sale_date: '2026-07-26',
        platform: 'eBay',
        gross_sale_price: 61.99
      })
    }), env);
    assert.equal(upsertRes.status, 201);
    const upsertBody = await upsertRes.json();
    assert.equal(upsertBody.sale.buyer_shipping_paid, 5.99);
    assert.equal(upsertBody.sale.actual_shipping_cost, 6.10);
    assert.equal(upsertBody.sale.promoted_listing_fee, 1.25);

    // 5. Gap 2: PUT /v1/sales/:id updates ebay_order_id, ebay_order_id_source, fee_reconciled_at & rejects unknown fields
    const badSalePut = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/sales/${saleBody.sale.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({ unknown_sale_col: 'nope' })
    }), env);
    assert.equal(badSalePut.status, 400);
    assert.ok((await badSalePut.json()).error.includes('unknown_sale_col'));

    const putSaleRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/sales/${saleBody.sale.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({
        ebay_order_id: '24-14938-99999',
        ebay_order_id_source: 'manual',
        fee_reconciled_at: '2026-07-27 12:00:00'
      })
    }), env);
    assert.equal(putSaleRes.status, 200);

    const getSaleRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/sales/${saleBody.sale.id}`, {
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
    }), env);
    const getSaleBody = await getSaleRes.json();
    assert.equal(getSaleBody.sale.ebay_order_id, '24-14938-99999');
    assert.equal(getSaleBody.sale.ebay_order_id_source, 'manual');
    assert.equal(getSaleBody.sale.fee_reconciled_at, '2026-07-27 12:00:00');
  });

  it('Gap 13: DELETE /v1/items/:id and DELETE /v1/sales/:id require confirm: true or preview_token', async () => {
    const createRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({ item_name: 'Guard Test Item' })
    }), env);
    const { item } = await createRes.json();

    const unconfirmedDel = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${item.id}`, {
      method: 'DELETE',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
    }), env);
    assert.equal(unconfirmedDel.status, 400);
    assert.equal((await unconfirmedDel.json()).code, 'CONFIRMATION_REQUIRED');

    const dryRunDel = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${item.id}`, {
      method: 'DELETE',
      headers: museHeaders(),
      body: JSON.stringify({ dry_run: true })
    }), env);
    assert.equal(dryRunDel.status, 200);
    const { preview_token } = await dryRunDel.json();
    assert.ok(preview_token);

    const execDel = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${item.id}`, {
      method: 'DELETE',
      headers: museHeaders(),
      body: JSON.stringify({ preview_token })
    }), env);
    assert.equal(execDel.status, 200);
  });
});
