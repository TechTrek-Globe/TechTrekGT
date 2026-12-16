import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isLocalPickupPlatform,
  resolvePlatformSaleDefaults
} from '../src/utils/platformSaleDefaults.js';
import { DEFAULT_PLATFORMS } from '../functions/utils/platforms.js';
import { computeSaleMetrics } from '../functions/utils/auction.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { onRequestPut as updateSalePut } from '../functions/api/sales/[id].js';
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
    try { db.exec(mig); } catch (_) {}
  }
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) { boundParams = params; return this; },
        async first() { return db.prepare(sql).get(...boundParams) || null; },
        async all() { return { results: db.prepare(sql).all(...boundParams) }; },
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

describe('Platform Sale Defaults & Local Pickup Zero-Fee/Zero-Shipping Resolution', () => {
  const sampleItem = {
    id: 'item-test-1',
    est_shipping_cost: 6.50,
    buyer_shipping_cost: 0,
    true_total_cost: 20.00
  };

  test('Facebook Marketplace (Local) zeros out fees, shipping, processing, and ad fees', () => {
    const resolved = resolvePlatformSaleDefaults(
      'Facebook Marketplace (Local)',
      DEFAULT_PLATFORMS,
      { ...sampleItem, buyer_shipping_cost: 5.99 }
    );
    assert.strictEqual(resolved.isLocal, true);
    assert.strictEqual(resolved.platformFeePct, '0');
    assert.strictEqual(resolved.platformFlatFee, '0.00');
    assert.strictEqual(resolved.buyerShippingPaid, '0.00');
    assert.strictEqual(resolved.actualShippingCost, '0.00');
    assert.strictEqual(resolved.paymentProcessingAmt, '0.00');
    assert.strictEqual(resolved.promotedListingFee, '0.00');

    const metrics = computeSaleMetrics({
      gross_sale_price: 100,
      buyer_shipping_paid: Number(resolved.buyerShippingPaid),
      actual_shipping_cost: Number(resolved.actualShippingCost),
      platform_fee_pct: resolved.feePctFraction,
      platform_flat_fee: Number(resolved.platformFlatFee),
      payment_processing_amt: Number(resolved.paymentProcessingAmt),
      promoted_listing_fee: Number(resolved.promotedListingFee),
      true_total_cost: sampleItem.true_total_cost
    });
    assert.strictEqual(metrics.platform_fees_amt, 0);
    assert.strictEqual(metrics.net_proceeds, 100);
    assert.strictEqual(metrics.net_profit, 80);
  });

  test('Facebook Marketplace (Shipped) applies 5% fee and restores item shipping', () => {
    const resolved = resolvePlatformSaleDefaults('Facebook Marketplace (Shipped)', DEFAULT_PLATFORMS, sampleItem);
    assert.strictEqual(resolved.isLocal, false);
    assert.strictEqual(resolved.platformFeePct, '5');
    assert.strictEqual(resolved.platformFlatFee, '0.00');
    assert.strictEqual(resolved.actualShippingCost, '6.50');

    const metrics = computeSaleMetrics({
      gross_sale_price: 100,
      buyer_shipping_paid: Number(resolved.buyerShippingPaid),
      actual_shipping_cost: Number(resolved.actualShippingCost),
      platform_fee_pct: resolved.feePctFraction,
      platform_flat_fee: Number(resolved.platformFlatFee),
      payment_processing_amt: 0,
      promoted_listing_fee: 0,
      true_total_cost: sampleItem.true_total_cost
    });
    assert.strictEqual(metrics.platform_fees_amt, 5);
    assert.strictEqual(metrics.net_proceeds, 88.5);
  });

  test('Every default platform resolves its exact fee schedule and local/shipped behavior', () => {
    const cases = [
      { name: 'eBay', isLocal: false, feePct: '13.6', flatFee: '0.40', ship: '6.50' },
      { name: 'eBay (Promoted 2%)', isLocal: false, feePct: '15.6', flatFee: '0.40', ship: '6.50' },
      { name: 'eBay (Promoted 5%)', isLocal: false, feePct: '18.6', flatFee: '0.40', ship: '6.50' },
      { name: 'Facebook Marketplace (Local)', isLocal: true, feePct: '0', flatFee: '0.00', ship: '0.00' },
      { name: 'Facebook Marketplace (Shipped)', isLocal: false, feePct: '5', flatFee: '0.00', ship: '6.50' },
      { name: 'OfferUp', isLocal: false, feePct: '12.9', flatFee: '0.00', ship: '6.50' },
      { name: 'Mercari', isLocal: false, feePct: '10', flatFee: '0.00', ship: '6.50' },
      { name: 'Whatnot (Live)', isLocal: false, feePct: '8', flatFee: '0.30', ship: '6.50' },
      { name: 'COMC', isLocal: false, feePct: '20', flatFee: '0.00', ship: '6.50' },
      { name: 'PWCC', isLocal: false, feePct: '20', flatFee: '0.00', ship: '6.50' },
      { name: 'Craigslist', isLocal: true, feePct: '0', flatFee: '0.00', ship: '0.00' },
      { name: 'Other', isLocal: false, feePct: '0', flatFee: '0.00', ship: '6.50' }
    ];

    for (const tc of cases) {
      const resolved = resolvePlatformSaleDefaults(tc.name, DEFAULT_PLATFORMS, sampleItem);
      assert.strictEqual(resolved.isLocal, tc.isLocal, `${tc.name} isLocal mismatch`);
      assert.strictEqual(resolved.platformFeePct, tc.feePct, `${tc.name} feePct mismatch`);
      assert.strictEqual(resolved.platformFlatFee, tc.flatFee, `${tc.name} flatFee mismatch`);
      assert.strictEqual(resolved.actualShippingCost, tc.ship, `${tc.name} actualShippingCost mismatch`);
    }
  });

  test('User-configured custom platforms take precedence over defaults', () => {
    const customPlatforms = [
      { id: 'plat-1', name: 'eBay', fee_pct: 0.125, flat_fee: 0.30, notes: 'Store subscriber rate' },
      { id: 'plat-2', name: 'Local Card Show', fee_pct: 0, flat_fee: 0, notes: 'Local pickup cash table' }
    ];

    const ebay = resolvePlatformSaleDefaults('eBay', customPlatforms, sampleItem);
    assert.strictEqual(ebay.platformFeePct, '12.5');
    assert.strictEqual(ebay.platformFlatFee, '0.30');
    assert.strictEqual(ebay.actualShippingCost, '6.50');

    const cardShow = resolvePlatformSaleDefaults('Local Card Show', customPlatforms, sampleItem);
    assert.strictEqual(cardShow.isLocal, true);
    assert.strictEqual(cardShow.platformFeePct, '0');
    assert.strictEqual(cardShow.actualShippingCost, '0.00');
  });

  test('isLocalPickupPlatform distinguishes Local from Shipped accurately', () => {
    assert.strictEqual(isLocalPickupPlatform('Facebook Marketplace (Local)'), true);
    assert.strictEqual(isLocalPickupPlatform('Facebook Marketplace (Shipped)'), false);
    assert.strictEqual(isLocalPickupPlatform('Craigslist'), true);
    assert.strictEqual(isLocalPickupPlatform('Private Sale'), true);
    assert.strictEqual(isLocalPickupPlatform('eBay'), false);
  });
});

describe('Sold Item & Sale Details Editing Integration', () => {
  let mockDb;
  let authCookie;
  let env;
  const testUserId = 'usr-sold-edit-test';

  beforeEach(async () => {
    mockDb = createMockD1();
    env = { DB: mockDb, JWT_SECRET: TEST_JWT_SECRET };
    mockDb._raw.exec(`
      INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at)
      VALUES ('${testUserId}', 'soldedit@techtrekgt.test', 'hash', 'Sold Edit Tester', 'user', 0, datetime('now'));

      INSERT INTO auction_invoices (id, user_id, invoice_ref, description, base_total, created_at)
      VALUES ('inv-sold-1', '${testUserId}', '5102313', 'Pristine Invoice', 18.42, datetime('now'));

      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, category, unit_price, true_total_cost,
        status, platform, platform_fee_pct, platform_flat_fee, est_shipping_cost,
        actual_sell_price, date_sold, sku, created_at, updated_at
      ) VALUES (
        'item-sold-1', '${testUserId}', 'inv-sold-1', 'Joe Johnson Signed Jersey', 'Jersey', 18.42, 4.37,
        'Sold', 'eBay', 0.136, 0.40, 6.50,
        40.00, '2026-12-15', 'OP-260701-SOLD', datetime('now'), datetime('now')
      );

      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, buyer_handle, gross_sale_price,
        buyer_shipping_paid, actual_shipping_cost, platform_fee_pct, platform_flat_fee,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee, net_proceeds,
        true_total_cost, net_profit, roi_pct, ebay_order_id, created_at
      ) VALUES (
        'sale-sold-1', '${testUserId}', 'item-sold-1', '2026-12-15', 'eBay', 'buyer123', 40.00,
        6.95, 6.82, 0.136, 0.40,
        5.84, 0, 1.50, 32.79,
        4.37, 28.42, 6.5034, '20-15300-45922', datetime('now')
      );
    `);

    const token = await createToken({
      userId: testUserId,
      email: 'soldedit@techtrekgt.test',
      role: 'user',
      is_admin: 0
    }, TEST_JWT_SECRET);
    authCookie = `auth_token=${token}`;
  });

  test('PUT /api/items/:id updates sold item details without clobbering existing auction_sales payout/shipping/order', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/items/item-sold-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        item_name: 'Joe Johnson Signed Atlanta Hawks Jersey (JSA)',
        athlete_person: 'Joe Johnson',
        notes: 'Updated sold item notes',
        status: 'Sold',
        est_shipping_cost: 6.50
      })
    });

    const res = await updateItemPut({ request: req, env });
    assert.strictEqual(res.status, 200);

    const itemRow = mockDb._raw.prepare('SELECT item_name, athlete_person, notes FROM auction_items WHERE id = ?').get('item-sold-1');
    assert.strictEqual(itemRow.item_name, 'Joe Johnson Signed Atlanta Hawks Jersey (JSA)');
    assert.strictEqual(itemRow.athlete_person, 'Joe Johnson');
    assert.strictEqual(itemRow.notes, 'Updated sold item notes');

    const saleRow = mockDb._raw.prepare('SELECT buyer_shipping_paid, actual_shipping_cost, promoted_listing_fee, net_proceeds, ebay_order_id FROM auction_sales WHERE id = ?').get('sale-sold-1');
    assert.strictEqual(Number(saleRow.buyer_shipping_paid), 6.95);
    assert.strictEqual(Number(saleRow.actual_shipping_cost), 6.82);
    assert.strictEqual(Number(saleRow.promoted_listing_fee), 1.50);
    assert.strictEqual(Number(saleRow.net_proceeds), 32.79);
    assert.strictEqual(saleRow.ebay_order_id, '20-15300-45922');
  });

  test('PUT /api/sales/:id syncs platform onto auction_items when switching sale to Facebook Marketplace (Local)', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/sales/sale-sold-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({
        platform: 'Facebook Marketplace (Local)',
        platform_fee_pct: 0,
        platform_flat_fee: 0,
        buyer_shipping_paid: 0,
        actual_shipping_cost: 0,
        payment_processing_amt: 0,
        promoted_listing_fee: 0,
        net_proceeds: 40.00
      })
    });

    const res = await updateSalePut({ request: req, env });
    assert.strictEqual(res.status, 200);

    const saleRow = mockDb._raw.prepare('SELECT platform, buyer_shipping_paid, actual_shipping_cost, platform_fees_amt, net_proceeds FROM auction_sales WHERE id = ?').get('sale-sold-1');
    assert.strictEqual(saleRow.platform, 'Facebook Marketplace (Local)');
    assert.strictEqual(Number(saleRow.buyer_shipping_paid), 0);
    assert.strictEqual(Number(saleRow.actual_shipping_cost), 0);
    assert.strictEqual(Number(saleRow.platform_fees_amt), 0);
    assert.strictEqual(Number(saleRow.net_proceeds), 40.00);

    const itemRow = mockDb._raw.prepare('SELECT platform FROM auction_items WHERE id = ?').get('item-sold-1');
    assert.strictEqual(itemRow.platform, 'Facebook Marketplace (Local)');
  });
});
