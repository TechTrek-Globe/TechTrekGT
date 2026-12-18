import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EST_SHIPPING_COST,
  MIN_EST_SHIPPING_COST,
  enforceMinShippingCost
} from '../functions/utils/constants.js';
import { computePricingFloors } from '../functions/utils/auction.js';
import {
  buildFormFromItem,
  buildItemPayloadFromForm
} from '../src/utils/itemFormMapper.js';
import { onRequestPost as invoicesPost } from '../functions/api/invoices/index.js';
import { onRequestPut as itemPut, onRequestGet as itemGet } from '../functions/api/items/[id].js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const migration0018 = fs.readFileSync(path.join(__dirname, '../migrations/0018_min_shipping_695.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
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
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    }
  };
}

describe('Minimum $6.95 Estimated Outbound Shipping Enforcement', () => {
  test('enforceMinShippingCost clamps empty, zero, and sub-$6.95 values up to at least $6.95', () => {
    assert.equal(MIN_EST_SHIPPING_COST, 6.95);
    assert.equal(DEFAULT_EST_SHIPPING_COST, 6.95);
    assert.equal(enforceMinShippingCost(null), 6.95);
    assert.equal(enforceMinShippingCost(undefined), 6.95);
    assert.equal(enforceMinShippingCost(''), 6.95);
    assert.equal(enforceMinShippingCost(0), 6.95);
    assert.equal(enforceMinShippingCost('0.00'), 6.95);
    assert.equal(enforceMinShippingCost(4.5), 6.95);
    assert.equal(enforceMinShippingCost(6.5), 6.95);
    assert.equal(enforceMinShippingCost(0, 14.5), 14.5);
    assert.equal(enforceMinShippingCost(4.5, 14.5), 6.95);
    assert.equal(enforceMinShippingCost(18), 18);
    assert.equal(enforceMinShippingCost(14.567), 14.57);
  });

  test('itemFormMapper clamps est_shipping_cost to >= $6.95 on hydration and payload serialization', () => {
    const hydratedZero = buildFormFromItem({
      id: 'item-1',
      item_name: 'Signed Photo',
      category: 'Photo',
      est_shipping_cost: 0
    });
    assert.equal(hydratedZero.est_shipping_cost, '6.95');

    const hydratedBat = buildFormFromItem({
      id: 'item-2',
      item_name: 'Signed Bat',
      category: 'Bat',
      est_shipping_cost: 0
    });
    assert.equal(hydratedBat.est_shipping_cost, '14.50');

    const payloadLow = buildItemPayloadFromForm({
      ...hydratedZero,
      est_shipping_cost: '4.50'
    });
    assert.equal(payloadLow.est_shipping_cost, 6.95);
  });

  describe('API & D1 Migration 0018 Enforcement', () => {
    let mockDb;
    let authCookie;
    const userId = 'usr-min-ship-1';

    beforeEach(async () => {
      mockDb = createMockD1();
      mockDb._raw.prepare(`
        INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(userId, 'ship@techtrekgt.test', 'hash', 'Ship Tester', 'user', 0);

      const token = await createToken({ userId, email: 'ship@techtrekgt.test', role: 'user', is_admin: 0 }, TEST_JWT_SECRET);
      authCookie = `auth_token=${token}`;
    });

    test('POST /api/invoices enforces >= $6.95 when est_shipping_cost is omitted or 0', async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authCookie },
        body: JSON.stringify({
          invoice_ref: 'INV-MIN-SHIP-1',
          items: [
            { item_name: 'Signed Photo', category: 'Photo', unit_price: 20 },
            { item_name: 'Signed Helmet', category: 'Helmet', unit_price: 50, est_shipping_cost: 0 },
            { item_name: 'Signed Card', category: 'Card', unit_price: 15, est_shipping_cost: 4.5 }
          ]
        })
      });

      const res = await invoicesPost({ request: req, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
      assert.equal(res.status, 201);

      const rows = mockDb._raw.prepare('SELECT item_name, est_shipping_cost FROM auction_items WHERE user_id = ? ORDER BY item_name ASC').all(userId);
      const byName = new Map(rows.map(r => [r.item_name, Number(r.est_shipping_cost)]));
      assert.equal(byName.get('Signed Photo'), 6.95);
      assert.equal(byName.get('Signed Helmet'), 14.5);
      assert.equal(byName.get('Signed Card'), 6.95);
    });

    test('PUT /api/items/:id and GET /api/items/:id enforce >= $6.95 and recompute min_sell_price', async () => {
      mockDb._raw.prepare(`
        INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES (?, ?, ?)
      `).run('inv-ship-put', userId, 'INV-PUT-SHIP');
      mockDb._raw.prepare(`
        INSERT INTO auction_items (
          id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost,
          platform, platform_fee_pct, platform_flat_fee, est_shipping_cost, buyer_shipping_cost
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('item-ship-put', userId, 'inv-ship-put', 'Test Jersey', 'Jersey', 'Listed', 40, 40, 'eBay', 0.136, 0.4, 0, 6.95);

      const getRes = await itemGet({
        request: new Request('https://techtrekgt.com/outpost/api/items/item-ship-put', { headers: { Cookie: authCookie } }),
        env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET }
      });
      assert.equal(getRes.status, 200);
      const getData = await getRes.json();
      assert.equal(getData.item.est_shipping_cost, 6.95);

      const putRes = await itemPut({
        request: new Request('https://techtrekgt.com/outpost/api/items/item-ship-put', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: authCookie },
          body: JSON.stringify({ est_shipping_cost: 0 })
        }),
        env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET }
      });
      assert.equal(putRes.status, 200);

      const row = mockDb._raw.prepare('SELECT est_shipping_cost, min_sell_price FROM auction_items WHERE id = ?').get('item-ship-put');
      assert.equal(Number(row.est_shipping_cost), 6.95);
      const expectedPricing = computePricingFloors({
        true_total_cost: 40,
        est_shipping_cost: 6.95,
        platform_flat_fee: 0.4,
        platform_fee_pct: 0.136,
        boost_pct: 0,
        target_margin_pct: 0.15
      });
      assert.equal(Number(row.min_sell_price), expectedPricing.min_sell_price);
    });

    test('POST /api/import/batch upgrades missing or sub-$6.95 shipping on insert', async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authCookie },
        body: JSON.stringify({
          invoices: [{ id: 'inv-batch-ship', invoice_ref: 'BATCH-SHIP-1' }],
          items: [
            { id: 'item-b1', invoice_id: 'inv-batch-ship', item_name: 'Batch Zero', category: 'Photo', unit_price: 20, est_shipping_cost: 0 },
            { id: 'item-b2', invoice_id: 'inv-batch-ship', item_name: 'Batch Low', category: 'Photo', unit_price: 20, est_shipping_cost: 4.5 },
            { id: 'item-b3', invoice_id: 'inv-batch-ship', item_name: 'Batch High', category: 'Guitar', unit_price: 100, est_shipping_cost: 45 }
          ]
        })
      });

      const res = await batchImportPost({ request: req, env: { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET } });
      assert.equal(res.status, 200);

      const rows = mockDb._raw.prepare('SELECT id, est_shipping_cost FROM auction_items WHERE user_id = ?').all(userId);
      const map = new Map(rows.map(r => [r.id, Number(r.est_shipping_cost)]));
      assert.equal(map.get('item-b1'), 6.95);
      assert.equal(map.get('item-b2'), 6.95);
      assert.equal(map.get('item-b3'), 45);
    });

    test('Migration 0018 backfills legacy rows < $6.95 and aligns non-Sold break-even floors', () => {
      mockDb._raw.exec(`
        INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-mig', '${userId}', 'INV-MIG-0018');
        INSERT INTO auction_items (
          id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost,
          platform, platform_fee_pct, platform_flat_fee, boost_pct, target_margin_pct,
          est_shipping_cost, buyer_shipping_cost, min_sell_price, suggested_list_price
        ) VALUES
          ('m-zero-photo', '${userId}', 'inv-mig', 'Zero Photo', 'Photo', 'Listed', 20, 20, 'eBay', 0.136, 0.40, 0, 0.15, 0, 6.95, 16.66, 19.16),
          ('m-zero-bat',   '${userId}', 'inv-mig', 'Zero Bat',   'Bat',   'Listed', 50, 50, 'eBay', 0.136, 0.40, 0, 0.15, 0, 12.99, 45.34, 52.14),
          ('m-650-jersey', '${userId}', 'inv-mig', '6.50 Jersey','Jersey','Available', 30, 30, 'eBay', 0.136, 0.40, 0, 0.15, 6.50, 0, 42.71, 49.12),
          ('m-sold-zero',  '${userId}', 'inv-mig', 'Sold Item',  'Photo', 'Sold',   20, 20, 'eBay', 0.136, 0.40, 0, 0.15, 0, 6.95, 11.29, 12.98);
      `);

      mockDb._raw.exec(migration0018);

      const rows = mockDb._raw.prepare('SELECT id, est_shipping_cost, min_sell_price, suggested_list_price FROM auction_items WHERE user_id = ?').all(userId);
      const map = new Map(rows.map(r => [r.id, r]));

      assert.equal(Number(map.get('m-zero-photo').est_shipping_cost), 6.95);
      const expectedPhotoFloor = computePricingFloors({
        true_total_cost: 20, est_shipping_cost: 6.95, buyer_shipping_cost: 6.95,
        platform_flat_fee: 0.40, platform_fee_pct: 0.136, boost_pct: 0, target_margin_pct: 0.15
      });
      assert.equal(Number(map.get('m-zero-photo').min_sell_price), expectedPhotoFloor.min_sell_price);
      assert.equal(Number(map.get('m-zero-photo').suggested_list_price), expectedPhotoFloor.suggested_list_price);

      assert.equal(Number(map.get('m-zero-bat').est_shipping_cost), 14.5);
      const expectedBatFloor = computePricingFloors({
        true_total_cost: 50, est_shipping_cost: 14.5, buyer_shipping_cost: 12.99,
        platform_flat_fee: 0.40, platform_fee_pct: 0.136, boost_pct: 0, target_margin_pct: 0.15
      });
      assert.equal(Number(map.get('m-zero-bat').min_sell_price), expectedBatFloor.min_sell_price);

      assert.equal(Number(map.get('m-650-jersey').est_shipping_cost), 6.95);
      assert.equal(Number(map.get('m-sold-zero').est_shipping_cost), 6.95);
      assert.equal(Number(map.get('m-sold-zero').min_sell_price), 11.29, 'Sold item historical floor preserved');
    });
  });
});
