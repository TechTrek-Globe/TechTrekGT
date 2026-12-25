import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { runAttentionDetection, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import { normalizeAuthenticatorForSnapshot } from '../functions/utils/syncSnapshot.js';
import { listOperationsOrders, listOperationsCases } from '../functions/utils/ebayOperations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-att-ops-1';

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

describe('Attention Rule Fixes (Gaps 6-9) & Operations Pagination (Gap 10)', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  beforeEach(() => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version)
      VALUES (?, 'att@techtrekgt.com', 'hash', 'Attention Owner', 'Active', 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
      VALUES ('inv-1', ?, 'INV-001', 100, '2026-06-01')
    `).run(USER_ID);
    env = { DB: db, JWT_SECRET: 'test-att-jwt-secret-32-bytes-minimum' };
  });

  it('Gap 7: normalizes PSA, JSA, Beckett/BAS, Schwartz, and COJO aliases', () => {
    assert.equal(normalizeAuthenticatorForSnapshot('Professional Sports Authenticator (PSA)'), 'PSA/DNA');
    assert.equal(normalizeAuthenticatorForSnapshot('Professional Sports (PSA/DNA)'), 'PSA/DNA');
    assert.equal(normalizeAuthenticatorForSnapshot('PSA'), 'PSA/DNA');
    assert.equal(normalizeAuthenticatorForSnapshot('James Spence (JSA)'), 'JSA');
    assert.equal(normalizeAuthenticatorForSnapshot('Beckett Authentication Services (BAS)'), 'Beckett');
    assert.equal(normalizeAuthenticatorForSnapshot('Beckett (BAS)'), 'Beckett');
    assert.equal(normalizeAuthenticatorForSnapshot('Schwartz Sports Authentic'), 'Schwartz');
    assert.equal(normalizeAuthenticatorForSnapshot('COJO Sportscards'), 'COJO');
  });

  it('Gap 6 (Adjustment 2) & Gaps 8-9: clears linked-sale warnings regardless of source and exempts bundle children', async () => {
    // 1. Three older linked sales with recorded fees (manual, auto, null sources)
    for (const [idx, orderId, src] of [
      [1, '06-15088-69557', 'manual'],
      [2, '07-14949-42490', 'auto'],
      [3, '20-14930-88078', null]
    ]) {
      db._raw.prepare(`
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, unit_price, true_total_cost)
        VALUES (?, ?, 'inv-1', ?, ?, 'Sold', 20, 20)
      `).run(`item-s${idx}`, USER_ID, `Sold Item ${idx}`, `OP-260601-000${idx}`);
      db._raw.prepare(`
        INSERT INTO auction_sales (
          id, user_id, item_id, sale_date, platform, gross_sale_price,
          platform_fees_amt, net_proceeds, true_total_cost, net_profit, roi_pct,
          ebay_order_id, ebay_order_id_source, fee_reconciled_at
        ) VALUES (?, ?, ?, '2026-06-15', 'eBay', 60, 8.50, 51.50, 20, 31.50, 1.575, ?, ?, NULL)
      `).run(`sale-s${idx}`, USER_ID, `item-s${idx}`, orderId, src);
    }

    // 2. Bundle parent + child (Rosas glove pattern OP-261107-S3G9)
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        attributes, unit_price, true_total_cost
      ) VALUES (
        'item-parent', ?, 'inv-1', 'Bundle Lead', 'OP-261107-LEAD', 'Listed', '336888999000', '444555666', 'OP-261107-LEAD',
        '{"ebay_title":"Bundle Lead"}', 30, 30
      )
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, bundle_parent_id, unit_price, true_total_cost
      ) VALUES (
        'item-rosas', ?, 'inv-1', 'Rosas Glove Child', 'OP-261107-S3G9', 'Listed', 'item-parent', 10, 10
      )
    `).run(USER_ID);

    await runAttentionDetection(env, USER_ID, { trigger: 'manual', mode: 'd1_only' });

    const openItems = db._raw.prepare("SELECT rule, item_id FROM attention_items WHERE user_id = ? AND status = 'open'").all(USER_ID);
    assert.equal(openItems.filter(r => r.rule === ATTENTION_RULES.SALE_FEE_DISCREPANCY).length, 0);
    assert.equal(openItems.filter(r => r.rule === ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID && r.item_id === 'item-rosas').length, 0);
    assert.equal(openItems.filter(r => r.rule === ATTENTION_RULES.MISSING_EBAY_TITLE && r.item_id === 'item-rosas').length, 0);
  });

  it('Gap 10: paginates and date-filters GET /v1/ebay/operations/orders and cases', async () => {
    for (let i = 1; i <= 5; i++) {
      db._raw.prepare(`
        INSERT INTO ebay_orders (
          id, user_id, ebay_order_id, order_created_at, order_payment_status, order_fulfillment_status, cancel_state
        ) VALUES (?, ?, ?, ?, 'PAID', 'FULFILLED', 'NONE_REQUESTED')
      `).run(`eo-${i}`, USER_ID, `24-14938-0000${i}`, `2026-07-0${i}T12:00:00Z`);
    }

    const page1 = await listOperationsOrders(db, USER_ID, { page: 1, limit: 2 });
    assert.equal(page1.orders.length, 2);
    assert.equal(page1.total, 5);
    assert.equal(page1.pagination.pages, 3);
    assert.equal(page1.pagination.has_more, true);

    const page3 = await listOperationsOrders(db, USER_ID, { page: 3, limit: 2 });
    assert.equal(page3.orders.length, 1);
    assert.equal(page3.pagination.has_more, false);

    const ranged = await listOperationsOrders(db, USER_ID, { from: '2026-07-02', to: '2026-07-04' });
    assert.equal(ranged.total, 3);

    const casesRes = await listOperationsCases(db, USER_ID, { page: 1, limit: 10 });
    assert.equal(casesRes.total, 0);
    assert.equal(casesRes.pagination.limit, 10);
  });

  it('Fix 2: GET /v1/ebay/operations/orders?from=2026-01-01 backfills historical Fulfillment orders beyond cached 14 without overwriting last_ebay_sync_at', async () => {
    const testMuseKey = 'muse-ops-backfill-test-key';
    const jwtSecret = 'test-att-jwt-secret-32-bytes-minimum';
    const encAccess = await encryptToken('mock-ops-access-token', jwtSecret);
    const encRefresh = await encryptToken('mock-ops-refresh-token', jwtSecret);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-ops-1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
    `).run(USER_ID, encAccess, encRefresh, 'https://api.ebay.com/oauth/api_scope/sell.fulfillment');
    const sentinelSyncAt = '2026-12-01T10:00:00Z';
    db._raw.prepare(`
      INSERT INTO outpost_sync_settings (user_id, last_ebay_sync_at) VALUES (?, ?)
    `).run(USER_ID, sentinelSyncAt);

    // Seed 14 recent cached orders (Sep-Dec 2026)
    for (let i = 1; i <= 14; i++) {
      const month = i <= 7 ? '09' : '11';
      const day = String(((i - 1) % 7) + 10).padStart(2, '0');
      db._raw.prepare(`
        INSERT INTO ebay_orders (
          id, user_id, ebay_order_id, order_created_at, order_payment_status, order_fulfillment_status, cancel_state
        ) VALUES (?, ?, ?, ?, 'PAID', 'FULFILLED', 'NONE_REQUESTED')
      `).run(`eo-rec-${i}`, USER_ID, `24-15000-${String(i).padStart(5, '0')}`, `2026-${month}-${day}T12:00:00Z`);
    }

    const fulfillmentUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/fulfillment/v1/order')) {
        fulfillmentUrls.push(u);
        const isPage2 = u.includes('offset=3');
        const batch = isPage2
          ? [
              { orderId: '24-14938-62726', creationDate: '2026-07-26T15:00:00.000Z', lastModifiedDate: '2026-07-27T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Topps Super Box', lineItemCost: { value: '61.99', currency: 'USD' } }], pricingSummary: { total: { value: '61.99', currency: 'USD' }, deliveryCost: { value: '0.00', currency: 'USD' } } },
              { orderId: '24-14900-00005', creationDate: '2026-05-12T10:00:00.000Z', lastModifiedDate: '2026-05-13T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Older Item 5', lineItemCost: { value: '20.00', currency: 'USD' } }] },
              { orderId: '24-14900-00006', creationDate: '2026-06-15T10:00:00.000Z', lastModifiedDate: '2026-06-16T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Older Item 6', lineItemCost: { value: '30.00', currency: 'USD' } }] }
            ]
          : [
              { orderId: '24-14900-00001', creationDate: '2026-01-10T10:00:00.000Z', lastModifiedDate: '2026-01-11T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Older Item 1', lineItemCost: { value: '15.00', currency: 'USD' } }] },
              { orderId: '24-14900-00002', creationDate: '2026-02-14T10:00:00.000Z', lastModifiedDate: '2026-02-15T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Older Item 2', lineItemCost: { value: '25.00', currency: 'USD' } }] },
              { orderId: '24-14900-00003', creationDate: '2026-03-20T10:00:00.000Z', lastModifiedDate: '2026-03-21T10:00:00.000Z', orderPaymentStatus: 'PAID', orderFulfillmentStatus: 'FULFILLED', lineItems: [{ title: 'Older Item 3', lineItemCost: { value: '35.00', currency: 'USD' } }] }
            ];
        return new Response(JSON.stringify({
          orders: batch,
          total: 6,
          ...(isPage2 ? {} : { next: 'https://api.ebay.com/sell/fulfillment/v1/order?offset=3' })
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const reqEnv = {
      ...env,
      TOKEN_ENCRYPTION_KEY: jwtSecret,
      MUSE_API_KEY: testMuseKey,
      MUSE_OWNER_USER_ID: USER_ID
    };

    const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/orders?from=2026-01-01&page=1&limit=10', {
      method: 'GET',
      headers: { 'X-Muse-Api-Key': testMuseKey }
    }), reqEnv);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.backfill_ran, true);
    assert.equal(body.backfilled_count, 6);
    assert.equal(body.total, 20);
    assert.equal(body.orders.length, 10);
    assert.equal(body.pagination.total, 20);
    assert.equal(body.pagination.page, 1);
    assert.equal(body.pagination.limit, 10);
    assert.equal(body.pagination.pages, 2);
    assert.equal(body.pagination.has_more, true);

    assert.ok(fulfillmentUrls.length >= 1);
    assert.ok(decodeURIComponent(fulfillmentUrls[0]).includes('creationdate:[2026-01-01T00:00:00.000Z..'));

    const settingsRow = db._raw.prepare('SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(settingsRow.last_ebay_sync_at, sentinelSyncAt);
  });
});
