import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as vinescoutInventoryGet } from '../functions/api/export/vinescout-inventory.js';
import { onRequestGet as vinescoutSalesGet } from '../functions/api/export/vinescout-sales.js';
import { resolveIntegrationUserId, hashSecret, generateIntegrationSecret } from '../functions/utils/apiIntegrations.js';
import worker from '../src/worker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const MUSE_TEST_KEY = 'vscout-sold-sync-muse-test-key';

const EM_DASH = '\u2014';
const TODAY = new Date().toISOString().slice(0, 10);

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  const calls = [];

  return {
    _raw: db,
    calls,
    prepare(sql) {
      let boundParams = [];
      const statement = {
        _sql: sql,
        bind(...params) {
          boundParams = params;
          return this;
        },
        async first() {
          const stmt = db.prepare(sql);
          return stmt.get(...boundParams) || null;
        },
        async all() {
          calls.push({ sql, params: boundParams.slice() });
          const stmt = db.prepare(sql);
          return { results: stmt.all(...boundParams) };
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
      return statement;
    }
  };
}

describe('VSCOUT-SOLD-01: Outpost to VScout sold-status export contract', () => {
  let mockDb;
  let env;
  let integrationKey;
  const userId = 'usr-vscout-sold-01';
  const invoiceId = 'inv-vscout-sold-01';

  async function getInventory() {
    const req = new Request('https://techtrekgt.com/outpost/api/export/vinescout-inventory', {
      headers: { 'X-VineScout-Auth': integrationKey }
    });
    const res = await vinescoutInventoryGet({ request: req, env });
    assert.strictEqual(res.status, 200);
    return res.json();
  }

  async function getSales() {
    const req = new Request('https://techtrekgt.com/outpost/api/export/vinescout-sales', {
      headers: { 'X-VineScout-Auth': integrationKey }
    });
    const res = await vinescoutSalesGet({ request: req, env });
    assert.strictEqual(res.status, 200);
    return res.json();
  }

  function insertItem(item) {
    mockDb._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, asin, order_id,
        is_vinescout, date_sold, actual_sell_price, notes, attributes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id,
      userId,
      item.invoice_id || invoiceId,
      item.item_name,
      item.sku === undefined ? null : item.sku,
      item.status,
      item.asin === undefined ? null : item.asin,
      item.order_id === undefined ? null : item.order_id,
      item.is_vinescout === undefined ? 0 : item.is_vinescout,
      item.date_sold === undefined ? null : item.date_sold,
      item.actual_sell_price === undefined ? null : item.actual_sell_price,
      item.notes === undefined ? null : item.notes,
      item.attributes === undefined ? null : item.attributes
    );
  }

  function insertSale(sale) {
    mockDb._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, gross_sale_price,
        net_proceeds, true_total_cost, net_profit, roi_pct,
        platform_fees_amt, actual_shipping_cost
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sale.id,
      userId,
      sale.item_id,
      sale.sale_date,
      sale.platform || 'eBay',
      sale.gross_sale_price,
      sale.net_proceeds === undefined ? 0 : sale.net_proceeds,
      0,
      sale.net_profit === undefined ? 0 : sale.net_profit,
      0,
      0,
      0
    );
  }

  beforeEach(async () => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      MUSE_API_KEY: MUSE_TEST_KEY,
      MUSE_OWNER_USER_ID: userId
    };

    mockDb._raw.prepare(
      "INSERT INTO users (id, name, email, password_hash) VALUES (?, ?, ?, 'hash')"
    ).run(userId, 'VScout Sold Tester', 'vscout-sold-01@techtrekgt.test');

    mockDb._raw.prepare(
      'INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES (?, ?, ?)'
    ).run(invoiceId, userId, '4824728');

    // Sibling invoice with an AMAZON- ref used by the Vine-linked fixtures.
    mockDb._raw.prepare(
      'INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES (?, ?, ?)'
    ).run('inv-vscout-sold-amazon', userId, 'AMAZON-B0G118T227-113-2806572-5898642');

    integrationKey = generateIntegrationSecret();
    const integrationHash = await hashSecret(integrationKey);
    mockDb._raw.prepare(
      "INSERT INTO api_integrations (id, user_id, secret_hash, label) VALUES ('int-sold-01', ?, ?, 'VineScout')"
    ).run(userId, integrationHash);

    assert.strictEqual(await resolveIntegrationUserId(integrationKey, env), userId);
  });


  test('1. OP-261023-JMXA non-Vine sold item appears in sold and stays absent from the Vine-gated sales export', async () => {
    // Active sibling item proves data stays intact next to the additive sold array.
    insertItem({
      id: 'item-active-01',
      item_name: 'Active Vine Item',
      sku: 'OP-261023-ACTV',
      status: 'Listed',
      asin: 'B0G118T227',
      order_id: '113-2806572-5898642',
      is_vinescout: 1,
      invoice_id: 'inv-vscout-sold-amazon',
      attributes: JSON.stringify({ asin: 'B0G118T227', source: 'amazon_vinescout' })
    });

    insertItem({
      id: 'item-jmxa',
      item_name: 'BottleBuddies Dino Tumbler Hugger',
      sku: 'OP-261023-JMXA',
      status: 'Sold',
      date_sold: '2026-10-23',
      actual_sell_price: 42.50,
      notes: 'Sold locally at card show'
    });
    insertSale({
      id: 'sale-jmxa',
      item_id: 'item-jmxa',
      sale_date: '2026-10-23',
      gross_sale_price: 42.50,
      net_proceeds: 39.75,
      net_profit: 39.75
    });

    const inventory = await getInventory();
    assert.strictEqual(inventory.success, true);
    assert.strictEqual(inventory.data.length, 1);
    assert.strictEqual(inventory.data[0].sku, 'OP-261023-ACTV');

    const sold = inventory.sold.find(entry => entry.sku === 'OP-261023-JMXA');
    assert.ok(sold, 'Expected OP-261023-JMXA in the additive sold array');
    assert.strictEqual(sold.status, 'Sold');
    assert.strictEqual(sold.salePrice, 42.50);
    assert.strictEqual(sold.saleDate, '2026-10-23');
    assert.strictEqual(sold.isVine, false);
    assert.strictEqual(sold.asin, null);
    assert.strictEqual(sold.orderId, null);

    const sales = await getSales();
    assert.ok(!sales.data.some(entry => entry.sku === 'OP-261023-JMXA'),
      'Non-Vine sold item must stay absent from the Vine-gated sales export');
  });

  test('2. OP-261023-GWZT sold item without an auction_sales row returns salePrice null and no invented today date', async () => {
    insertItem({
      id: 'item-gwzt',
      item_name: 'Signed Mini Helmet',
      sku: 'OP-261023-GWZT',
      status: 'Sold',
      date_sold: null,
      actual_sell_price: null
    });

    // No auction_sales row at all: price and date must both fail closed.
    const inventory = await getInventory();
    const sold = inventory.sold.find(entry => entry.sku === 'OP-261023-GWZT');
    assert.ok(sold, 'Expected OP-261023-GWZT in the additive sold array');
    assert.strictEqual(sold.salePrice, null);
    assert.strictEqual(sold.saleDate, null);

    const raw = JSON.stringify(sold);
    assert.ok(!raw.includes(TODAY), 'Sold payload must never invent today as the sale date');

    const sales = await getSales();
    assert.strictEqual(sales.data.length, 0, 'A sold item with no Vine lineage must not enter the Vine-gated sales export');
  });

  test('3. Sold Vine item exports on both endpoints', async () => {
    insertItem({
      id: 'item-vine-sold',
      item_name: 'Vine Sold Item',
      sku: 'OP-260914-DF02',
      status: 'Sold',
      date_sold: '2026-10-20',
      actual_sell_price: 70,
      invoice_id: 'inv-vscout-sold-amazon',
      attributes: JSON.stringify({ asin: 'B0H5VRLRMQ', order_id: '113-2593337-5812239' })
    });
    insertSale({
      id: 'sale-vine-sold',
      item_id: 'item-vine-sold',
      sale_date: '2026-10-20',
      gross_sale_price: 70,
      net_proceeds: 64.20,
      net_profit: 64.20
    });

    const inventory = await getInventory();
    const sold = inventory.sold.find(entry => entry.sku === 'OP-260914-DF02');
    assert.ok(sold, 'Expected the sold Vine item in the sold array');
    assert.strictEqual(sold.salePrice, 70);
    assert.strictEqual(sold.saleDate, '2026-10-20');
    assert.strictEqual(sold.asin, 'B0H5VRLRMQ');
    assert.strictEqual(sold.orderId, '113-2593337-5812239');
    assert.strictEqual(sold.isVine, true);

    const sales = await getSales();
    assert.strictEqual(sales.data.length, 1);
    assert.strictEqual(sales.data[0].sku, 'OP-260914-DF02');
    assert.strictEqual(sales.data[0].salePrice, 70);
    assert.strictEqual(sales.data[0].saleDate, '2026-10-20');
  });

  test('4. Column-only Vine linkage (asin, order_id, is_vinescout) exports on both endpoints', async () => {
    // asin column only: attributes, notes, and invoice_ref carry no Vine markers.
    insertItem({
      id: 'item-col-asin',
      item_name: 'Column ASIN Only Item',
      sku: 'OP-260701-QQPG',
      status: 'Sold',
      asin: 'B0GLGQFB8M',
      is_vinescout: 0,
      date_sold: '2026-12-23',
      actual_sell_price: 39.99
    });
    insertSale({
      id: 'sale-col-asin',
      item_id: 'item-col-asin',
      sale_date: '2026-12-23',
      gross_sale_price: 39.99,
      net_proceeds: 35.10,
      net_profit: 35.10
    });

    // order_id + is_vinescout columns only (no asin column, no attributes markers).
    insertItem({
      id: 'item-col-flag',
      item_name: 'Column Flag Only Item',
      sku: 'OP-260820-3FYF',
      status: 'Returned',
      order_id: '111-2212343-5265805',
      is_vinescout: 1,
      date_sold: '2026-09-08',
      actual_sell_price: 169
    });
    insertSale({
      id: 'sale-col-flag',
      item_id: 'item-col-flag',
      sale_date: '2026-09-08',
      gross_sale_price: 169,
      net_proceeds: 150.00,
      net_profit: 150.00
    });

    const inventory = await getInventory();
    const soldAsin = inventory.sold.find(entry => entry.sku === 'OP-260701-QQPG');
    const soldFlag = inventory.sold.find(entry => entry.sku === 'OP-260820-3FYF');
    assert.ok(soldAsin, 'Expected the asin-column item in the sold array');
    assert.ok(soldFlag, 'Expected the is_vinescout-column item in the sold array');
    assert.strictEqual(soldAsin.asin, 'B0GLGQFB8M');
    assert.strictEqual(soldAsin.isVine, true);
    assert.strictEqual(soldFlag.orderId, '111-2212343-5265805');
    assert.strictEqual(soldFlag.isVine, true);
    assert.strictEqual(soldFlag.status, 'Returned');

    const sales = await getSales();
    const salesSkus = sales.data.map(entry => entry.sku).sort();
    assert.deepStrictEqual(salesSkus, ['OP-260701-QQPG', 'OP-260820-3FYF']);
    const exportedAsin = sales.data.find(entry => entry.sku === 'OP-260701-QQPG');
    assert.strictEqual(exportedAsin.asin, 'B0GLGQFB8M');
    assert.strictEqual(exportedAsin.orderId, null);
  });



  test('5. sold export is bounded and uses positional binds only', async () => {
    insertItem({
      id: 'item-bind-01',
      item_name: 'Bounded Sold Item',
      sku: 'OP-260101-BND1',
      status: 'Sold',
      date_sold: '2026-01-05',
      actual_sell_price: 20
    });
    insertItem({
      id: 'item-bind-02',
      item_name: 'Empty SKU Sold Item',
      sku: '   ',
      status: 'Sold',
      date_sold: '2026-01-06',
      actual_sell_price: 25
    });

    const inventory = await getInventory();
    assert.strictEqual(inventory.sold.length, 1, 'Empty-SKU sold rows must be omitted');
    assert.strictEqual(inventory.sold[0].sku, 'OP-260101-BND1');

    const soldCall = mockDb.calls.find(call => call.sql.includes("i.status IN ('Sold', 'Returned')"));
    assert.ok(soldCall, 'Expected a dedicated sold-status D1 query');
    assert.ok(soldCall.sql.includes('LEFT JOIN auction_sales s ON s.item_id = i.id'), 'sold query must LEFT JOIN auction_sales');
    assert.ok(soldCall.sql.includes('ORDER BY COALESCE(i.date_sold, s.sale_date) DESC'), 'sold query must order newest first');
    assert.ok(soldCall.sql.includes('LIMIT ?'), 'sold query must bind its limit positionally');
    assert.ok(!soldCall.sql.includes('${'), 'sold query must stay static SQL with no interpolation');
    assert.deepStrictEqual(soldCall.params, [userId, 500], 'sold query must bind userId then the 500-row cap');
    assert.ok(soldCall.sql.includes('AND TRIM(i.sku) !='), 'sold query must omit empty-SKU rows in SQL');
  });

  test('6. Unauthenticated export requests still return 401', async () => {
    const invReq = new Request('https://techtrekgt.com/outpost/api/export/vinescout-inventory');
    const invRes = await vinescoutInventoryGet({ request: invReq, env });
    assert.strictEqual(invRes.status, 401);

    const salesReq = new Request('https://techtrekgt.com/outpost/api/export/vinescout-sales');
    const salesRes = await vinescoutSalesGet({ request: salesReq, env });
    assert.strictEqual(salesRes.status, 401);

    const badReq = new Request('https://techtrekgt.com/outpost/api/export/vinescout-inventory', {
      headers: { 'X-VineScout-Auth': 'not-a-real-integration-key' }
    });
    const badRes = await vinescoutInventoryGet({ request: badReq, env });
    assert.strictEqual(badRes.status, 401);
  });

  test('7. Zero em dashes in the export handlers, this contract test, and both payloads', async () => {
    const targets = [
      path.join(__dirname, '../functions/api/export/vinescout-inventory.js'),
      path.join(__dirname, '../functions/api/export/vinescout-sales.js'),
      __filename
    ];
    for (const target of targets) {
      const text = fs.readFileSync(target, 'utf8');
      assert.ok(!text.includes(EM_DASH), `${path.basename(target)} must contain zero em dashes`);
    }

    insertItem({
      id: 'item-dash-check',
      item_name: 'Dash Check Item',
      sku: 'OP-260202-DASH',
      status: 'Sold',
      asin: 'B0G118T227',
      is_vinescout: 1,
      date_sold: '2026-02-02',
      actual_sell_price: 15
    });
    insertSale({
      id: 'sale-dash-check',
      item_id: 'item-dash-check',
      sale_date: '2026-02-02',
      gross_sale_price: 15,
      net_proceeds: 13.20,
      net_profit: 13.20
    });

    const inventoryBody = JSON.stringify(await getInventory());
    const salesBody = JSON.stringify(await getSales());
    assert.ok(!inventoryBody.includes(EM_DASH), 'Inventory export payload must contain zero em dashes');
    assert.ok(!salesBody.includes(EM_DASH), 'Sales export payload must contain zero em dashes');
  });

  test('8. sanctioned MUSE API key authenticates both export routes on legacy and v1 paths without any cookie', async () => {
    const cases = [
      { path: '/outpost/api/export/vinescout-inventory', alias: 'legacy' },
      { path: '/outpost/api/v1/export/vinescout-inventory', alias: 'v1' },
      { path: '/outpost/api/export/vinescout-sales', alias: 'legacy' },
      { path: '/outpost/api/v1/export/vinescout-sales', alias: 'v1' }
    ];

    for (const entry of cases) {
      const unauth = await worker.fetch(new Request(`https://techtrekgt.com${entry.path}`), env);
      assert.strictEqual(unauth.status, 401, `${entry.path} must reject unauthenticated requests with 401`);
    }

    for (const entry of cases) {
      const headerAuth = await worker.fetch(new Request(`https://techtrekgt.com${entry.path}`, {
        headers: { 'X-Muse-Api-Key': MUSE_TEST_KEY }
      }), env);
      assert.strictEqual(headerAuth.status, 200, `${entry.path} must accept X-Muse-Api-Key without a cookie`);
      const body = await headerAuth.json();
      assert.strictEqual(body.success, true);
      assert.ok(typeof body.correlation_id === 'string' && body.correlation_id.length > 0,
        `${entry.path} must echo a correlation_id`);
      if (entry.alias === 'legacy') {
        assert.strictEqual(headerAuth.headers.get('X-Outpost-Api-Alias'), 'legacy');
      } else {
        assert.strictEqual(headerAuth.headers.get('X-Outpost-Api-Version'), '1');
      }

      const bearerAuth = await worker.fetch(new Request(`https://techtrekgt.com${entry.path}`, {
        headers: { 'Authorization': `Bearer ${MUSE_TEST_KEY}` }
      }), env);
      assert.strictEqual(bearerAuth.status, 200, `${entry.path} must accept the MUSE key as a Bearer token`);

      const vineAuth = await worker.fetch(new Request(`https://techtrekgt.com${entry.path}`, {
        headers: { 'X-VineScout-Auth': integrationKey }
      }), env);
      assert.strictEqual(vineAuth.status, 200, `${entry.path} must keep accepting the VineScout integration key`);
    }

    // Handler-level parity: a standalone call resolves the MUSE key too.
    const standalone = await vinescoutInventoryGet({
      request: new Request('https://techtrekgt.com/outpost/api/export/vinescout-inventory', {
        headers: { 'X-Muse-Api-Key': MUSE_TEST_KEY }
      }),
      env
    });
    assert.strictEqual(standalone.status, 200);

    // A wrong MUSE key stays unauthenticated.
    const wrongKey = await vinescoutInventoryGet({
      request: new Request('https://techtrekgt.com/outpost/api/export/vinescout-inventory', {
        headers: { 'X-Muse-Api-Key': 'not-the-muse-key' }
      }),
      env
    });
    assert.strictEqual(wrongKey.status, 401);
  });

  test('9. La Aurora x TUBR Gordo (OP-260820-3Z88) exports in sold with asin, order_id, sale date/price, match_basis and correlation_id', async () => {
    const itemId = 'item-8a840c62-283c-4490-afcb-64c87b87a981';

    insertItem({
      id: itemId,
      item_name: 'La Aurora x TUBR Gordo Collector Box',
      sku: 'OP-260820-3Z88',
      status: 'Sold',
      asin: 'B0H4J81NNK',
      order_id: '113-9792290-8645029',
      is_vinescout: 1,
      date_sold: '2026-08-25',
      actual_sell_price: 19.99,
      notes: 'Sold on eBay for 19.99 USD on 2026-08-25, order 06-15088-69557, listing 336715580473 | ASIN: B0H4J81NNK.'
    });
    insertSale({
      id: 'sale-c4a2c813-02b7-4f51-87b0-1239759d4387',
      item_id: itemId,
      sale_date: '2026-08-25',
      gross_sale_price: 19.99,
      net_proceeds: 11.63,
      net_profit: 11.63
    });

    const inventory = await getInventory();
    const sold = inventory.sold.find(entry => entry.sku === 'OP-260820-3Z88');
    assert.ok(sold, 'Expected OP-260820-3Z88 in the additive sold array');
    assert.strictEqual(sold.status, 'Sold');
    assert.strictEqual(sold.asin, 'B0H4J81NNK');
    assert.strictEqual(sold.orderId, '113-9792290-8645029');
    assert.strictEqual(sold.order_id, '113-9792290-8645029');
    assert.strictEqual(sold.salePrice, 19.99);
    assert.strictEqual(sold.sale_price, 19.99);
    assert.strictEqual(sold.saleDate, '2026-08-25');
    assert.strictEqual(sold.sale_date, '2026-08-25');
    assert.strictEqual(sold.match_basis, 'asin_order_id');
    assert.strictEqual(sold.isVine, true);
    assert.ok(typeof sold.correlation_id === 'string' && sold.correlation_id.length > 0);
    assert.strictEqual(sold.correlation_id, inventory.correlation_id, 'sold entries must echo the payload correlation_id');

    // The Outpost SKU is never rewritten to the local VScout alias SKU.
    const raw = JSON.stringify(inventory);
    assert.ok(!raw.includes('OP-261023-GWZT'), 'Export must never emit the local alias SKU OP-261023-GWZT');

    // match_basis degrades cleanly for weaker lineage.
    insertItem({
      id: 'item-basis-asin',
      item_name: 'ASIN Only Sold Item',
      sku: 'OP-261203-ASON',
      status: 'Sold',
      asin: 'B0GBASISON',
      date_sold: '2026-12-03',
      actual_sell_price: 12
    });
    insertItem({
      id: 'item-basis-sku',
      item_name: 'SKU Only Sold Item',
      sku: 'OP-261203-SKUO',
      status: 'Sold',
      date_sold: '2026-12-03',
      actual_sell_price: 13
    });

    const second = await getInventory();
    const asinOnly = second.sold.find(entry => entry.sku === 'OP-261203-ASON');
    const skuOnly = second.sold.find(entry => entry.sku === 'OP-261203-SKUO');
    assert.ok(asinOnly, 'Expected the asin-only sold row');
    assert.ok(skuOnly, 'Expected the sku-only sold row');
    assert.strictEqual(asinOnly.match_basis, 'asin');
    assert.strictEqual(asinOnly.order_id, null);
    assert.strictEqual(skuOnly.match_basis, 'sku');
    assert.strictEqual(skuOnly.asin, null);
    assert.strictEqual(skuOnly.order_id, null);
  });
});
