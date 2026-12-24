import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { executeEbayPull, MAX_AUTO_SALE_RECORDS_PER_PULL } from '../functions/api/ebay/sync-all.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const mig0022 = fs.readFileSync(path.join(__dirname, '../migrations/0022_sync_audit_and_review_queue.sql'), 'utf8');
const mig0025 = fs.readFileSync(path.join(__dirname, '../migrations/0025_operations_orders_cases_payouts_offers.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_TOKEN_ENCRYPTION_KEY = 'test-dedicated-token-encryption-key-32b';

function createMockD1({ withEbayOrders = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  db.exec(mig0022);
  if (withEbayOrders) {
    db.exec(mig0025);
  }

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
    async batch(stmts) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    }
  };
}

async function seedUserAndToken(mockDb, userId) {
  const encAccess = await encryptToken('mock-ebay-access-token', TEST_TOKEN_ENCRYPTION_KEY);
  const encRefresh = await encryptToken('mock-ebay-refresh-token', TEST_TOKEN_ENCRYPTION_KEY);
  const futureExp = new Date(Date.now() + 3600 * 1000).toISOString();
  const futureRefresh = new Date(Date.now() + 86400 * 1000).toISOString();

  mockDb._raw.exec(`
    INSERT INTO users (id, email, password_hash, name, role, token_version)
    VALUES ('${userId}', 'seller@techtrekgt.test', 'salt:310000:hash', 'Seller', 'user', 0);
    INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
    VALUES ('inv_auto_1', '${userId}', 'INV-AUTO-1', 100.0);
  `);
  mockDb._raw.prepare(`
    INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
    VALUES (?, ?, ?, ?, ?, ?, 'sell.inventory sell.fulfillment sell.finances')
  `).run(`tok_${userId}`, userId, encAccess, encRefresh, futureExp, futureRefresh);
}

function makeOrderFetchHandler({ orders = [], offers = [], inventoryItems = [], financesHandler = null }) {
  return async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('/sell/inventory/v1/inventory_item?')) {
      return new Response(JSON.stringify({ inventoryItems, total: inventoryItems.length }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (urlStr.includes('/sell/inventory/v1/offer?')) {
      return new Response(JSON.stringify({ offers, total: offers.length }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (urlStr.includes('/sell/fulfillment/v1/order')) {
      return new Response(JSON.stringify({ orders, total: orders.length }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (urlStr.includes('/sell/finances/v1/transaction')) {
      if (financesHandler) return financesHandler(urlStr);
      return new Response(JSON.stringify({ transactions: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

describe('[Option A] Auto-record unambiguous exact paid eBay orders in executeEbayPull', () => {
  let mockDb;
  let env;
  const userId = 'usr_autorecord_01';
  let originalFetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    mockDb = createMockD1({ withEbayOrders: true });
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'test-client-id',
      EBAY_CLIENT_SECRET: 'test-client-secret',
      EBAY_ENVIRONMENT: 'production'
    };
    await seedUserAndToken(mockDb, userId);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('exact paid non-canceled order records sale, flips Sold/quantity=0, backfills ebay_orders, resolves alert, writes sync_audit', async () => {
    const itemId = 'item_divincenzo_1';
    mockDb._raw.exec(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, ebay_listing_id, ebay_inventory_sku,
        current_list_price, unit_price, true_total_cost, status, listing_status, quantity, platform, created_at
      ) VALUES (
        '${itemId}', '${userId}', 'inv_auto_1', 'Donte DiVincenzo Signed Jersey', 'OP-260701-QQPG',
        '336898008420', 'OP-260701-QQPG', 39.99, 15.00, 15.00, 'Listed', 'Active', 1, 'eBay', datetime('now')
      );
      INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
      VALUES ('alt_pending_1', '${userId}', '${itemId}', 'PENDING_SALE_MATCH', 39.99, 39.99, 0, 0, datetime('now'));
      INSERT INTO ebay_orders (id, user_id, ebay_order_id, legacy_order_id, sale_id, item_id, ebay_listing_id, sku, order_payment_status, order_fulfillment_status, gross_item_amount, buyer_shipping_amount)
      VALUES ('eord_1', '${userId}', '18-15588-91703', '18-15588-91703', NULL, '${itemId}', '336898008420', 'OP-260701-QQPG', 'PAID', 'NOT_STARTED', 39.99, 6.95);
    `);

    globalThis.fetch = makeOrderFetchHandler({
      orders: [{
        orderId: '18-15588-91703',
        legacyOrderId: '18-15588-91703',
        creationDate: '2026-12-23T20:45:45.000Z',
        buyer: { username: 'victi_8309' },
        orderPaymentStatus: 'PAID',
        orderFulfillmentStatus: 'NOT_STARTED',
        cancelStatus: { cancelState: 'NONE_REQUESTED' },
        pricingSummary: { deliveryCost: { value: '6.95', currency: 'USD' } },
        lineItems: [{
          lineItemId: 'li-1',
          legacyItemId: '336898008420',
          sku: 'OP-260701-QQPG',
          quantity: 1,
          lineItemCost: { value: '39.99', currency: 'USD' }
        }]
      }],
      financesHandler: () => new Response(JSON.stringify({
        transactions: [{
          transactionType: 'SALE',
          orderId: '18-15588-91703',
          totalFeeBasisAmount: { value: '46.94', currency: 'USD' },
          orderLineItems: [{
            marketplaceFees: [{ feeType: 'FINAL_VALUE_FEE', amount: { value: '6.22', currency: 'USD' } }]
          }]
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });

    const res = await executeEbayPull(env, userId, { isAutoPoll: false, actor: 'jon_ui' });
    assert.strictEqual(res.httpStatus, 200);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.sold_recorded_count, 1);
    assert.strictEqual(res.body.updated_count, 1);
    assert.strictEqual(res.body.conflict_count, 0);

    const item = mockDb._raw.prepare('SELECT status, listing_status, quantity, actual_sell_price FROM auction_items WHERE id = ?').get(itemId);
    assert.strictEqual(item.status, 'Sold');
    assert.strictEqual(item.listing_status, 'Sold');
    assert.strictEqual(item.quantity, 0);
    assert.strictEqual(item.actual_sell_price, 39.99);

    const sale = mockDb._raw.prepare('SELECT * FROM auction_sales WHERE item_id = ?').get(itemId);
    assert.ok(sale);
    assert.strictEqual(sale.ebay_order_id, '18-15588-91703');
    assert.strictEqual(sale.gross_sale_price, 39.99);
    assert.ok(sale.fee_reconciled_at);

    const orderRow = mockDb._raw.prepare('SELECT sale_id FROM ebay_orders WHERE ebay_order_id = ?').get('18-15588-91703');
    assert.strictEqual(orderRow.sale_id, sale.id);

    const alertRow = mockDb._raw.prepare('SELECT is_read FROM auction_market_alerts WHERE id = ?').get('alt_pending_1');
    assert.strictEqual(alertRow.is_read, 1);

    const auditRow = mockDb._raw.prepare("SELECT * FROM sync_audit WHERE item_id = ? AND operation = 'sale_create'").get(itemId);
    assert.ok(auditRow);
    assert.strictEqual(auditRow.actor, 'jon_ui');
    assert.ok(auditRow.changes_json.includes('18-15588-91703'));
    assert.ok(auditRow.changes_json.includes(sale.id));

    // Re-run pull: idempotency check (no duplicate sale)
    const res2 = await executeEbayPull(env, userId, { isAutoPoll: false, actor: 'system_job' });
    assert.strictEqual(res2.httpStatus, 200);
    assert.strictEqual(res2.body.sold_recorded_count, 0);
    const saleCount = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_sales WHERE item_id = ?').get(itemId).c;
    assert.strictEqual(saleCount, 1);
  });

  test('Finances API failure falls back cleanly and still records paid sale', async () => {
    const itemId = 'item_fin_fallback';
    mockDb._raw.exec(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, ebay_listing_id,
        current_list_price, unit_price, status, listing_status, quantity, platform, created_at
      ) VALUES (
        '${itemId}', '${userId}', 'inv_auto_1', 'Fallback Jersey', 'OP-FALLBACK-01',
        '336898000001', 50.00, 20.00, 'Listed', 'Active', 1, 'eBay', datetime('now')
      );
    `);

    globalThis.fetch = makeOrderFetchHandler({
      orders: [{
        orderId: 'ORD-FIN-429',
        creationDate: '2026-12-23T12:00:00.000Z',
        buyer: { username: 'buyer_fb' },
        orderPaymentStatus: 'PAID',
        cancelStatus: { cancelState: 'NONE_REQUESTED' },
        pricingSummary: { deliveryCost: { value: '5.00', currency: 'USD' } },
        lineItems: [{
          lineItemId: 'li-fb',
          legacyItemId: '336898000001',
          sku: 'OP-FALLBACK-01',
          quantity: 1,
          lineItemCost: { value: '50.00', currency: 'USD' }
        }]
      }],
      financesHandler: () => new Response('Rate limited', { status: 429 })
    });

    const res = await executeEbayPull(env, userId, { isAutoPoll: false, actor: 'system_job' });
    assert.strictEqual(res.body.sold_recorded_count, 1);
    const sale = mockDb._raw.prepare('SELECT * FROM auction_sales WHERE item_id = ?').get(itemId);
    assert.ok(sale);
    assert.strictEqual(sale.gross_sale_price, 50.00);
    assert.strictEqual(sale.fee_reconciled_at, null);
  });

  test('unpaid, canceled, zero-price, and partial multi-quantity orders stay parked', async () => {
    mockDb._raw.exec(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, ebay_listing_id, current_list_price, unit_price, status, listing_status, quantity, platform, created_at) VALUES
        ('item_unpaid', '${userId}', 'inv_auto_1', 'Unpaid Item', 'SKU-UNPAID', '400000000001', 25.00, 10.00, 'Listed', 'Active', 1, 'eBay', datetime('now')),
        ('item_cancel', '${userId}', 'inv_auto_1', 'Canceled Item', 'SKU-CANCEL', '400000000002', 30.00, 10.00, 'Listed', 'Active', 1, 'eBay', datetime('now')),
        ('item_zero',   '${userId}', 'inv_auto_1', 'Zero Item',     'SKU-ZERO',   '400000000003', 30.00, 10.00, 'Listed', 'Active', 1, 'eBay', datetime('now')),
        ('item_multi',  '${userId}', 'inv_auto_1', 'Multi Qty Item','SKU-MULTI',  '400000000004', 40.00, 10.00, 'Listed', 'Active', 3, 'eBay', datetime('now'));
    `);

    globalThis.fetch = makeOrderFetchHandler({
      orders: [
        {
          orderId: 'ORD-UNPAID',
          orderPaymentStatus: 'PENDING',
          cancelStatus: { cancelState: 'NONE_REQUESTED' },
          lineItems: [{ legacyItemId: '400000000001', sku: 'SKU-UNPAID', quantity: 1, lineItemCost: { value: '25.00' } }]
        },
        {
          orderId: 'ORD-CANCEL',
          orderPaymentStatus: 'PAID',
          cancelStatus: { cancelState: 'CANCELED' },
          lineItems: [{ legacyItemId: '400000000002', sku: 'SKU-CANCEL', quantity: 1, lineItemCost: { value: '30.00' } }]
        },
        {
          orderId: 'ORD-ZERO',
          orderPaymentStatus: 'PAID',
          cancelStatus: { cancelState: 'NONE_REQUESTED' },
          lineItems: [{ legacyItemId: '400000000003', sku: 'SKU-ZERO', quantity: 1, lineItemCost: { value: '0.00' } }]
        },
        {
          orderId: 'ORD-MULTI',
          orderPaymentStatus: 'PAID',
          cancelStatus: { cancelState: 'NONE_REQUESTED' },
          lineItems: [{ legacyItemId: '400000000004', sku: 'SKU-MULTI', quantity: 1, lineItemCost: { value: '40.00' } }]
        }
      ]
    });

    const res = await executeEbayPull(env, userId, { isAutoPoll: false, actor: 'system_job' });
    assert.strictEqual(res.body.sold_recorded_count, 0);
    assert.strictEqual(res.body.conflict_count, 4);

    const salesCount = mockDb._raw.prepare('SELECT COUNT(*) AS c FROM auction_sales').get().c;
    assert.strictEqual(salesCount, 0);

    const multi = mockDb._raw.prepare("SELECT status, quantity FROM auction_items WHERE id = 'item_multi'").get();
    assert.strictEqual(multi.status, 'Listed');
    assert.strictEqual(multi.quantity, 3);
  });

  test('legacy schema without ebay_orders table still updates auction_items and resolves alerts', async () => {
    const legacyDb = createMockD1({ withEbayOrders: false });
    await seedUserAndToken(legacyDb, userId);
    legacyDb._raw.exec(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, ebay_listing_id,
        current_list_price, unit_price, status, listing_status, quantity, platform, created_at
      ) VALUES (
        'item_legacy', '${userId}', 'inv_auto_1', 'Legacy Schema Item', 'SKU-LEGACY',
        '500000000009', 45.00, 15.00, 'Listed', 'Active', 1, 'eBay', datetime('now')
      );
      INSERT INTO auction_market_alerts (id, user_id, item_id, alert_type, old_value, new_value, percentage_change, is_read, created_at)
      VALUES ('alt_legacy_1', '${userId}', 'item_legacy', 'PENDING_SALE_MATCH', 45.00, 45.00, 0, 0, datetime('now'));
    `);

    globalThis.fetch = makeOrderFetchHandler({
      orders: [{
        orderId: 'ORD-LEGACY-1',
        creationDate: '2026-12-23T10:00:00.000Z',
        orderPaymentStatus: 'PAID',
        cancelStatus: { cancelState: 'NONE_REQUESTED' },
        lineItems: [{ legacyItemId: '500000000009', sku: 'SKU-LEGACY', quantity: 1, lineItemCost: { value: '45.00' } }]
      }]
    });

    const res = await executeEbayPull({ ...env, DB: legacyDb }, userId, { isAutoPoll: false, actor: 'system_job' });
    assert.strictEqual(res.body.sold_recorded_count, 1);

    const item = legacyDb._raw.prepare("SELECT status, listing_status, quantity FROM auction_items WHERE id = 'item_legacy'").get();
    assert.strictEqual(item.status, 'Sold');
    assert.strictEqual(item.listing_status, 'Sold');
    assert.strictEqual(item.quantity, 0);

    const alertRow = legacyDb._raw.prepare("SELECT is_read FROM auction_market_alerts WHERE id = 'alt_legacy_1'").get();
    assert.strictEqual(alertRow.is_read, 1);
  });

  test('enforces MAX_AUTO_SALE_RECORDS_PER_PULL cap and defers excess orders', async () => {
    const total = MAX_AUTO_SALE_RECORDS_PER_PULL + 1;
    const orders = [];
    for (let i = 1; i <= total; i++) {
      mockDb._raw.exec(`
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, ebay_listing_id, current_list_price, unit_price, status, listing_status, quantity, platform, created_at)
        VALUES ('item_cap_${i}', '${userId}', 'inv_auto_1', 'Cap Item ${i}', 'SKU-CAP-${i}', '60000000000${i}', 20.00, 5.00, 'Listed', 'Active', 1, 'eBay', datetime('now'));
      `);
      orders.push({
        orderId: `ORD-CAP-${i}`,
        creationDate: '2026-12-23T10:00:00.000Z',
        orderPaymentStatus: 'PAID',
        cancelStatus: { cancelState: 'NONE_REQUESTED' },
        lineItems: [{ legacyItemId: `60000000000${i}`, sku: `SKU-CAP-${i}`, quantity: 1, lineItemCost: { value: '20.00' } }]
      });
    }

    globalThis.fetch = makeOrderFetchHandler({ orders });
    const res = await executeEbayPull(env, userId, { isAutoPoll: false, actor: 'system_job' });
    assert.strictEqual(res.body.sold_recorded_count, MAX_AUTO_SALE_RECORDS_PER_PULL);
    assert.strictEqual(res.body.conflict_count, 1);
    assert.strictEqual(res.body.conflicts[0].reason, 'auto_record_deferred_budget');
  });

  test('sync-all.js and auto-record test contain zero em dashes', () => {
    const syncSrc = fs.readFileSync(path.join(__dirname, '../functions/api/ebay/sync-all.js'), 'utf8');
    const testSrc = fs.readFileSync(__filename, 'utf8');
    assert.ok(!syncSrc.includes('\u2014'), 'sync-all.js must not contain em dashes');
    assert.ok(!testSrc.includes('\u2014'), 'auto-record-paid-ebay-sales.test.js must not contain em dashes');
  });
});
