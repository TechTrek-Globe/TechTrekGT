import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EBAY_INVENTORY_LOCATION_KEY,
  EBAY_BULK_MIGRATE_MAX_IDS,
  ensureInventoryLocation,
  bulkMigrateListings,
  createEbayListing,
  updateEbayListingPrice,
  updateEbayListingSku,
  reviseEbayListing,
  buildInventoryConditionDescriptors
} from '../functions/api/ebay/tokenHelper.js';
import { onRequestPost as migrateListingsPost } from '../functions/api/ebay/migrate-listings.js';
import { onRequestPost as pushSkuPost } from '../functions/api/ebay/push-sku.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-phase2c-minimum-32-bytes-length';
const TEST_ENC_KEY = 'test-enc-key-phase2c-32-bytes-length-ok!';
const USER_ID = 'usr-p2c-writes';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';
const READONLY_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';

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
          const stmt = db.prepare(sql);
          return stmt.get(...boundParams) || null;
        },
        async all() {
          const stmt = db.prepare(sql);
          return { results: stmt.all(...boundParams) };
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(statements) {
      return Promise.all(statements.map(s => s.run()));
    }
  };
}

function jsonResponse(body, status = 200) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body === undefined ? null : body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function xmlResponse(xml) {
  return new Response(xml, { status: 200, headers: { 'Content-Type': 'text/xml' } });
}

/**
 * General eBay REST/Trading fetch stub for Phase 2C write tests.
 * Records every call as { method, url, body, headers } and never touches the network.
 */
function stubEbayRest(options = {}) {
  const opts = {
    locationExists: true,
    offersBySku: {},
    inventoryItems: {},
    createOfferId: 'OFFER-NEW',
    publishListingId: '990000000001',
    bulkMigrate: null,
    tradingXml: null,
    extra: null,
    ...options
  };
  const calls = [];
  const offerPrices = new Map();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    let body = null;
    if (typeof init.body === 'string' && init.body.trim().startsWith('{')) {
      try { body = JSON.parse(init.body); } catch (_) { body = null; }
    }
    calls.push({ method, url: u, body, headers: init.headers || {} });

    if (typeof opts.extra === 'function') {
      const custom = await opts.extra({ method, url: u, body, headers: init.headers || {}, calls, opts });
      if (custom) return custom;
    }

    if (u.includes('/ws/api.dll')) {
      const callName = init?.headers?.['X-EBAY-API-CALL-NAME'] || 'Trading';
      const xml = typeof opts.tradingXml === 'function'
        ? opts.tradingXml({ callName, body: init.body || '' })
        : `<${callName}Response><Ack>Failure</Ack></${callName}Response>`;
      return xmlResponse(xml);
    }
    if (u.includes(`/sell/inventory/v1/location/${EBAY_INVENTORY_LOCATION_KEY}/enable`)) {
      return jsonResponse(null, 204);
    }
    if (u.includes(`/sell/inventory/v1/location/${EBAY_INVENTORY_LOCATION_KEY}`)) {
      if (method === 'GET') {
        return opts.locationExists
          ? jsonResponse({ merchantLocationKey: EBAY_INVENTORY_LOCATION_KEY, merchantLocationStatus: 'ENABLED' })
          : jsonResponse({ errors: [{ message: 'Location not found' }] }, 404);
      }
      return jsonResponse(null, 204);
    }
    if (u.includes('/sell/inventory/v1/bulk_migrate_listing')) {
      const requests = Array.isArray(body?.requests) ? body.requests : [];
      const listingIds = requests.map(r => String(r.listingId));
      const responses = typeof opts.bulkMigrate === 'function'
        ? await opts.bulkMigrate({ listingIds, requests })
        : [];
      return jsonResponse({ responses });
    }
    if (u.includes('/sell/inventory/v1/offer?')) {
      const sku = new URL(u).searchParams.get('sku');
      const offers = opts.offersBySku[sku] || [];
      return jsonResponse({ offers, total: offers.length });
    }
    if (u.includes('/publish')) {
      return jsonResponse({ listingId: opts.publishListingId });
    }
    if (u.endsWith('/sell/inventory/v1/offer') && method === 'POST') {
      return jsonResponse({ offerId: opts.createOfferId });
    }
    if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
      const offerId = decodeURIComponent(u.split('/sell/inventory/v1/offer/')[1].split('?')[0]);
      const allOffers = Object.values(opts.offersBySku).flat();
      const match = allOffers.find(o => String(o?.offerId) === offerId) || { offerId };
      const price = offerPrices.get(offerId);
      return jsonResponse({
        ...match,
        ...(price ? { pricingSummary: { price: { currency: 'USD', value: price } } } : {})
      });
    }
    if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
      return jsonResponse({});
    }
    if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
      const reqs = Array.isArray(body?.requests) ? body.requests : [];
      for (const r of reqs) {
        for (const o of (r.offers || [])) {
          if (o?.price?.value) offerPrices.set(String(o.offerId), String(o.price.value));
        }
      }
      const responses = reqs.flatMap(r => (r.offers || []).map(o => ({ statusCode: 200, sku: r.sku, offerId: o.offerId })));
      return jsonResponse({ responses });
    }
    if (u.includes('/sell/inventory/v1/inventory_item/')) {
      const sku = decodeURIComponent(u.split('/inventory_item/')[1].split('?')[0]);
      if (method === 'GET') {
        return opts.inventoryItems[sku]
          ? jsonResponse(opts.inventoryItems[sku])
          : jsonResponse({ errors: [{ message: 'Inventory item not found' }] }, 404);
      }
      if (method === 'PUT' || method === 'DELETE') return jsonResponse(null, 204);
    }
    if (u.includes('/sell/account/v1/')) {
      return jsonResponse({ errors: [{ errorId: 20403, message: 'Not opted in to Business Policies' }] }, 400);
    }
    throw new Error(`Unhandled fetch in Phase 2C stub: ${method} ${u}`);
  };

  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

async function buildFixture(scopes = WRITE_SCOPES) {
  const db = createMockD1();
  db._raw.prepare(`
    INSERT INTO users (id, email, password_hash, name, token_version)
    VALUES (?, 'p2c@techtrek.test', 'hash', 'Phase 2C Seller', 1)
  `).run(USER_ID);

  const encAccess = await encryptToken('ebay-access-token-p2c', TEST_ENC_KEY);
  const encRefresh = await encryptToken('ebay-refresh-token-p2c', TEST_ENC_KEY);
  const futureExp = new Date(Date.now() + 7200 * 1000).toISOString();
  const farFuture = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

  db._raw.prepare(`
    INSERT INTO ebay_oauth_tokens (
      id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at
    ) VALUES ('tok-p2c', ?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(USER_ID, encAccess, encRefresh, futureExp, farFuture, scopes);

  db._raw.prepare(`
    INSERT INTO auction_invoices (id, user_id, invoice_ref)
    VALUES ('inv-p2c', ?, 'INV-P2C')
  `).run(USER_ID);

  const authToken = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
  return {
    db,
    env: {
      DB: db,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
      EBAY_ENV: 'sandbox'
    },
    cookie: `auth_token=${authToken}`
  };
}

function insertItem(db, { id, sku = null, listingId = null, status = 'Listed', bundleParentId = null, offerId = null, inventorySku = null }) {
  db._raw.prepare(`
    INSERT INTO auction_items (
      id, user_id, invoice_id, item_name, sku, unit_price, true_total_cost,
      current_list_price, est_shipping_cost, platform_flat_fee, platform_fee_pct,
      status, ebay_listing_id, bundle_parent_id, ebay_offer_id, ebay_inventory_sku,
      date_acquired, created_at
    ) VALUES (?, ?, 'inv-p2c', ?, ?, 10, 10, 40, 0, 0, 0, ?, ?, ?, ?, ?, '2026-01-15', datetime('now'))
  `).run(id, USER_ID, `Item ${id}`, sku, status, listingId, bundleParentId, offerId, inventorySku);
}

describe('Phase 2C Sell Inventory write helpers', () => {
  test('bulk_migrate_listing chunks listing IDs at max 5 per request', async () => {
    assert.equal(EBAY_BULK_MIGRATE_MAX_IDS, 5);
    const stub = stubEbayRest({
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'SUCCESS',
        sku: `SKU-${listingId}`,
        offerId: `OFFER-${listingId}`
      }))
    });
    try {
      const ids = ['100000000001', '100000000002', '100000000003', '100000000004', '100000000005', '100000000006', '100000000007'];
      const results = await bulkMigrateListings({ EBAY_ENV: 'sandbox' }, 'token', ids);
      const bulkCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.equal(bulkCalls.length, 2, 'Seven listing IDs must be split into two chunk requests');
      assert.equal(bulkCalls[0].body.requests.length, 5);
      assert.equal(bulkCalls[1].body.requests.length, 2);
      assert.equal(bulkCalls[0].body.requests.every(r => typeof r.listingId === 'string'), true);
      assert.equal(results.length, 7);
      assert.equal(results[5].offerId, 'OFFER-100000000006');
      assert.equal(results[6].status, 'SUCCESS');
    } finally {
      stub.restore();
    }
  });

  test('ensureInventoryLocation creates and enables the outpost-default location with Decatur GA defaults', async () => {
    const stub = stubEbayRest({ locationExists: false });
    try {
      const result = await ensureInventoryLocation({ EBAY_ENV: 'sandbox' }, 'token');
      assert.equal(result.success, true);
      assert.equal(result.key, EBAY_INVENTORY_LOCATION_KEY);
      assert.equal(result.created, true);
      assert.equal(result.enabled, true);

      const createCall = stub.calls.find(c => c.method === 'POST' && c.url.endsWith(`/location/${EBAY_INVENTORY_LOCATION_KEY}`));
      assert.ok(createCall, 'Must POST the missing location');
      assert.equal(createCall.body.merchantLocationStatus, 'ENABLED');
      assert.equal(createCall.body.address.city, 'Decatur');
      assert.equal(createCall.body.address.stateOrProvince, 'GA');
      assert.equal(createCall.body.address.postalCode, '30033');
      assert.equal(createCall.body.address.country, 'US');

      const enableCall = stub.calls.find(c => c.method === 'POST' && c.url.endsWith(`/location/${EBAY_INVENTORY_LOCATION_KEY}/enable`));
      assert.ok(enableCall, 'Must enable the created location');
    } finally {
      stub.restore();
    }
  });

  test('ensureInventoryLocation skips create and enable when the location already exists', async () => {
    const stub = stubEbayRest({ locationExists: true });
    try {
      const result = await ensureInventoryLocation({ EBAY_ENV: 'sandbox' }, 'token');
      assert.equal(result.success, true);
      assert.equal(result.created, false);
      assert.equal(stub.calls.filter(c => c.method === 'POST').length, 0, 'Existing location must not be recreated');
    } finally {
      stub.restore();
    }
  });
});

describe('Phase 2C revise, price, and SKU Inventory flows', () => {
  let db;
  let env;
  let cookie;

  beforeEach(async () => {
    const fixture = await buildFixture(WRITE_SCOPES);
    db = fixture.db;
    env = fixture.env;
    cookie = fixture.cookie;
  });

  test('updateEbayListingPrice updates pricingSummary.price on the resolved offer', async () => {
    insertItem(db, { id: 'item-price', sku: 'OP-P2C-PRICE', listingId: '555000000001' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-PRICE': [{ offerId: 'OFFER-PRICE', sku: 'OP-P2C-PRICE', listing: { listingId: '555000000001' } }]
      }
    });
    try {
      const result = await updateEbayListingPrice(env, 'token', '555000000001', 41.5);
      assert.equal(result.success, true);
      assert.equal(result.ack, 'Success');
      assert.equal(result.price, '41.50');
      assert.equal(result.offer_id, 'OFFER-PRICE');
      assert.match(result.message, /41\.50/);

      const bulkCall = stub.calls.find(c => c.method === 'POST' && c.url.includes('/sell/inventory/v1/bulk_update_price_quantity'));
      assert.ok(bulkCall, 'Must POST bulk_update_price_quantity for minimal price update');
      assert.deepEqual(bulkCall.body.requests, [{
        sku: 'OP-P2C-PRICE',
        offers: [{ offerId: 'OFFER-PRICE', price: { currency: 'USD', value: '41.50' } }]
      }]);
      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Migrated listing must not use Trading');
    } finally {
      stub.restore();
    }
  });

  test('updateEbayListingPrice migrates an unmigrated listing then updates the offer', async () => {
    insertItem(db, { id: 'item-price-legacy', sku: 'OP-P2C-LEGACY', listingId: '555000000002' });
    let migrated = false;
    const stub = stubEbayRest({
      offersBySku: {},
      bulkMigrate: ({ listingIds }) => {
        migrated = true;
        return listingIds.map(listingId => ({ listingId, status: 'SUCCESS', sku: 'OP-P2C-LEGACY', offerId: 'OFFER-MIGRATED' }));
      },
      extra: ({ method, url }) => {
        if (migrated && method === 'GET' && url.includes('/sell/inventory/v1/offer?')) {
          return jsonResponse({ offers: [{ offerId: 'OFFER-MIGRATED', sku: 'OP-P2C-LEGACY', listing: { listingId: '555000000002' } }], total: 1 });
        }
        return null;
      }
    });
    try {
      const result = await updateEbayListingPrice(env, 'token', '555000000002', 55);
      assert.equal(result.success, true);
      assert.equal(result.offer_id, 'OFFER-MIGRATED');
      const bulkCall = stub.calls.find(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.ok(bulkCall, 'Unmigrated listing must trigger a single-listing migration');
      assert.deepEqual(bulkCall.body.requests, [{ listingId: '555000000002' }]);
    } finally {
      stub.restore();
    }
  });

  test('reviseEbayListing retries the inventory item without aspects when eBay rejects aspects', async () => {
    insertItem(db, { id: 'item-revise', sku: 'OP-P2C-REV', listingId: '555000000003', inventorySku: 'OP-P2C-REV' });
    let itemPutCount = 0;
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-REV': [{ offerId: 'OFFER-REV', sku: 'OP-P2C-REV', listing: { listingId: '555000000003' } }]
      },
      inventoryItems: {
        'OP-P2C-REV': {
          sku: 'OP-P2C-REV',
          condition: 'USED_GOOD',
          product: { title: 'Old title', description: 'Old body', imageUrls: ['https://i.ebayimg.com/images/g/rev/s-l1600.jpg'] },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      },
      extra: ({ method, url, body }) => {
        if (method === 'PUT' && url.includes('/sell/inventory/v1/inventory_item/OP-P2C-REV')) {
          itemPutCount += 1;
          if (itemPutCount === 1 && body?.product?.aspects) {
            return jsonResponse({ errors: [{ errorId: 25002, message: 'A required aspect for this category is missing.' }] }, 400);
          }
        }
        return null;
      }
    });
    try {
      const result = await reviseEbayListing(env, 'token', '555000000003', {
        title: 'Updated title',
        price: 89.99,
        condition: 'Used',
        brand: 'Panini',
        athlete: 'C.J. Stroud'
      });
      assert.equal(result.success, true);
      assert.equal(result.action, 'revised');
      assert.equal(result.listing_id, '555000000003');
      assert.equal(result.offer_id, 'OFFER-REV');
      assert.equal(itemPutCount, 2, 'Must retry the inventory item PUT without aspects');
      const itemPuts = stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-P2C-REV'));
      assert.equal(Object.prototype.hasOwnProperty.call(itemPuts[1].body.product, 'aspects'), false);
      const offerPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/offer/OFFER-REV'));
      assert.ok(offerPut);
      assert.deepEqual(offerPut.body.pricingSummary.price, { currency: 'USD', value: '89.99' });
    } finally {
      stub.restore();
    }
  });

  test('reviseEbayListing writes conditionDescription, keeps product fields, and maps Excellent to USED_EXCELLENT', async () => {
    insertItem(db, { id: 'item-revise-cond', sku: 'OP-P2C-COND', listingId: '555000000010', inventorySku: 'OP-P2C-COND' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-COND': [{ offerId: 'OFFER-COND', sku: 'OP-P2C-COND', listing: { listingId: '555000000010' } }]
      },
      inventoryItems: {
        'OP-P2C-COND': {
          sku: 'OP-P2C-COND',
          condition: 'USED_GOOD',
          product: {
            title: 'Old title',
            description: 'Old body',
            imageUrls: ['https://i.ebayimg.com/images/g/cond/s-l1600.jpg'],
            aspects: { Brand: ['Panini'] }
          },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      }
    });
    try {
      const result = await reviseEbayListing(env, 'token', '555000000010', {
        title: 'Crisp title',
        price: 50,
        brand: 'Panini',
        condition: 'Excellent',
        conditionDescription: 'Light wear on corners'
      });
      assert.equal(result.success, true);
      const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-P2C-COND'));
      assert.ok(itemPut, 'Must PUT the merged inventory item');
      assert.equal(itemPut.body.condition, 'USED_EXCELLENT');
      assert.equal(itemPut.body.conditionDescription, 'Light wear on corners');
      assert.equal(itemPut.body.product.title, 'Crisp title');
      assert.deepEqual(itemPut.body.product.aspects.Brand, ['Panini']);
    } finally {
      stub.restore();
    }
  });

  test('buildInventoryConditionDescriptors sorts by descriptor id and separates selection from free text', () => {
    const built = buildInventoryConditionDescriptors({
      condition_id: '2750',
      values: { '10002': '50011', '10001': '50001', 'bad-id': '1', '10004': [] },
      additional_info: { '10003': '  91827364  ', '10005': '   ' }
    });
    assert.deepEqual(built, [
      { name: '10001', values: ['50001'] },
      { name: '10002', values: ['50011'] },
      { name: '10003', additionalInfo: '91827364' }
    ]);
    assert.deepEqual(
      buildInventoryConditionDescriptors({ values: { '40001': ['400011', '400012'] } }),
      [{ name: '40001', values: ['400011', '400012'] }]
    );
    assert.deepEqual(buildInventoryConditionDescriptors(null), []);
    assert.deepEqual(buildInventoryConditionDescriptors(undefined), []);
    assert.deepEqual(buildInventoryConditionDescriptors({}), []);
  });

  test('reviseEbayListing writes conditionDescriptors and preserves them through the aspects retry', async () => {
    insertItem(db, { id: 'item-revise-desc', sku: 'OP-P2C-DESC', listingId: '555000000020', inventorySku: 'OP-P2C-DESC' });
    let itemPutCount = 0;
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-DESC': [{ offerId: 'OFFER-DESC', sku: 'OP-P2C-DESC', listing: { listingId: '555000000020' } }]
      },
      inventoryItems: {
        'OP-P2C-DESC': {
          sku: 'OP-P2C-DESC',
          condition: 'USED_GOOD',
          product: { title: 'Old title', description: 'Old body', imageUrls: ['https://i.ebayimg.com/images/g/desc/s-l1600.jpg'] },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      },
      extra: ({ method, url, body }) => {
        if (method === 'PUT' && url.includes('/sell/inventory/v1/inventory_item/OP-P2C-DESC')) {
          itemPutCount += 1;
          if (itemPutCount === 1 && body?.product?.aspects) {
            return jsonResponse({ errors: [{ errorId: 25002, message: 'A required aspect for this category is missing.' }] }, 400);
          }
        }
        return null;
      }
    });
    try {
      const result = await reviseEbayListing(env, 'token', '555000000020', {
        title: 'Graded card',
        price: 199.99,
        conditionId: '2750',
        conditionEnum: 'LIKE_NEW',
        brand: 'Panini',
        conditionDescriptors: {
          condition_id: '2750',
          values: { '10002': '50011', '10001': '50001' },
          additional_info: { '10003': '91827364' }
        }
      });
      assert.equal(result.success, true);
      const itemPuts = stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-P2C-DESC'));
      assert.equal(itemPuts.length, 2, 'Must retry the inventory item PUT without aspects');
      const expected = [
        { name: '10001', values: ['50001'] },
        { name: '10002', values: ['50011'] },
        { name: '10003', additionalInfo: '91827364' }
      ];
      assert.equal(itemPuts[0].body.condition, 'LIKE_NEW');
      assert.deepEqual(itemPuts[0].body.conditionDescriptors, expected);
      assert.deepEqual(itemPuts[1].body.conditionDescriptors, expected, 'Aspects retry must keep conditionDescriptors');
      assert.equal(Object.prototype.hasOwnProperty.call(itemPuts[1].body.product, 'aspects'), false);
    } finally {
      stub.restore();
    }
  });

  test('reviseEbayListing deletes stale conditionDescriptors when the payload passes null', async () => {
    insertItem(db, { id: 'item-revise-clear', sku: 'OP-P2C-CLR', listingId: '555000000021', inventorySku: 'OP-P2C-CLR' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-CLR': [{ offerId: 'OFFER-CLR', sku: 'OP-P2C-CLR', listing: { listingId: '555000000021' } }]
      },
      inventoryItems: {
        'OP-P2C-CLR': {
          sku: 'OP-P2C-CLR',
          condition: 'LIKE_NEW',
          conditionDescriptors: [{ name: '10001', values: ['50001'] }],
          product: { title: 'Graded card', description: 'Body', imageUrls: ['https://i.ebayimg.com/images/g/clr/s-l1600.jpg'] },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      }
    });
    try {
      const result = await reviseEbayListing(env, 'token', '555000000021', {
        title: 'Ungraded card',
        price: 29.99,
        condition: 'Very Good',
        conditionDescriptors: null
      });
      assert.equal(result.success, true);
      const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-P2C-CLR'));
      assert.ok(itemPut, 'Must PUT the merged inventory item');
      assert.equal(itemPut.body.condition, 'USED_VERY_GOOD');
      assert.equal(
        Object.prototype.hasOwnProperty.call(itemPut.body, 'conditionDescriptors'),
        false,
        'Stale conditionDescriptors must be removed on an explicit clear'
      );
    } finally {
      stub.restore();
    }
  });

  test('reviseEbayListing leaves existing conditionDescriptors untouched when the payload omits them', async () => {
    insertItem(db, { id: 'item-revise-keep', sku: 'OP-P2C-KEEP', listingId: '555000000022', inventorySku: 'OP-P2C-KEEP' });
    const existingDescriptors = [{ name: '40001', values: ['400011'] }];
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-KEEP': [{ offerId: 'OFFER-KEEP', sku: 'OP-P2C-KEEP', listing: { listingId: '555000000022' } }]
      },
      inventoryItems: {
        'OP-P2C-KEEP': {
          sku: 'OP-P2C-KEEP',
          condition: 'USED_VERY_GOOD',
          conditionDescriptors: existingDescriptors,
          product: { title: 'Raw card', description: 'Body', imageUrls: ['https://i.ebayimg.com/images/g/keep/s-l1600.jpg'] },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      }
    });
    try {
      const result = await reviseEbayListing(env, 'token', '555000000022', {
        title: 'Raw card title',
        price: 19.99
      });
      assert.equal(result.success, true);
      const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-P2C-KEEP'));
      assert.ok(itemPut, 'Must PUT the merged inventory item');
      assert.deepEqual(itemPut.body.conditionDescriptors, existingDescriptors);
    } finally {
      stub.restore();
    }
  });

  test('reviseEbayListing rejects a condition enum outside conditionPolicyEnums with 400', async () => {
    insertItem(db, { id: 'item-revise-policy', sku: 'OP-P2C-POL', listingId: '555000000011', inventorySku: 'OP-P2C-POL' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-P2C-POL': [{ offerId: 'OFFER-POL', sku: 'OP-P2C-POL', listing: { listingId: '555000000011' } }]
      },
      inventoryItems: {
        'OP-P2C-POL': {
          sku: 'OP-P2C-POL',
          condition: 'USED_GOOD',
          product: { title: 'Policy item', description: 'Body' },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      }
    });
    try {
      await assert.rejects(
        () => reviseEbayListing(env, 'token', '555000000011', {
          title: 'Policy item',
          price: 20,
          condition: 'Good',
          categoryId: '213',
          conditionPolicyEnums: ['NEW']
        }),
        (err) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, 'EBAY_CONDITION_NOT_ALLOWED');
          assert.match(err.message, /USED_GOOD/);
          assert.match(err.message, /213/);
          return true;
        }
      );
      assert.equal(stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/')).length, 0);
    } finally {
      stub.restore();
    }
  });

  test('updateEbayListingSku copies the inventory item to the new SKU and reassigns the offer', async () => {
    insertItem(db, { id: 'item-sku', sku: 'OP-OLD-4', listingId: '555000000004', inventorySku: 'OP-OLD-4' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-OLD-4': [{ offerId: 'OFFER-SKU', sku: 'OP-OLD-4', listing: { listingId: '555000000004' } }]
      },
      inventoryItems: {
        'OP-OLD-4': {
          sku: 'OP-OLD-4',
          condition: 'USED_GOOD',
          product: { title: 'SKU Test Item', description: 'Body', imageUrls: ['https://i.ebayimg.com/images/g/sku/s-l1600.jpg'] },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }
      }
    });
    try {
      const result = await updateEbayListingSku(env, 'token', '555000000004', 'OP-NEW-9');
      assert.equal(result.success, true);
      assert.equal(result.ack, 'Success');
      assert.equal(result.inventory_sku, 'OP-NEW-9');
      assert.equal(result.offer_id, 'OFFER-SKU');

      const copied = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/OP-NEW-9'));
      assert.ok(copied, 'Must copy the inventory item to the new SKU');
      assert.equal(Object.prototype.hasOwnProperty.call(copied.body, 'sku'), false);
      assert.equal(copied.body.product.title, 'SKU Test Item');

      const offerPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/offer/OFFER-SKU'));
      assert.ok(offerPut, 'Must reassign the offer SKU');
      assert.deepEqual(offerPut.body, { sku: 'OP-NEW-9' });
    } finally {
      stub.restore();
    }
  });

  test('updateEbayListingSku blocks a SKU already owned by another eBay listing with 409', async () => {
    insertItem(db, { id: 'item-sku-conflict', sku: 'OP-OWN-5', listingId: '555000000005', inventorySku: 'OP-OWN-5' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-OWN-5': [{ offerId: 'OFFER-OWN', sku: 'OP-OWN-5', listing: { listingId: '555000000005' } }],
        'OP-TAKEN': [{ offerId: 'OFFER-OTHER', sku: 'OP-TAKEN', listing: { listingId: '777777777777' } }]
      },
      inventoryItems: {
        'OP-OWN-5': { sku: 'OP-OWN-5', condition: 'USED_GOOD', product: { title: 'Owned Item' } }
      }
    });
    try {
      await assert.rejects(
        async () => updateEbayListingSku(env, 'token', '555000000005', 'OP-TAKEN'),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'EBAY_SKU_CONFLICT');
          assert.match(err.message, /already used by another eBay listing/);
          return true;
        }
      );
      assert.equal(stub.calls.filter(c => c.method === 'PUT').length, 0, 'No inventory overwrite may occur on conflict');
    } finally {
      stub.restore();
    }
  });

  test('push-sku persists ebay_inventory_sku without touching auction_items.sku', async () => {
    insertItem(db, { id: 'item-push', sku: 'OP-OLD-6', listingId: '555000000006' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-OLD-6': [{ offerId: 'OFFER-PUSH', sku: 'OP-OLD-6', listing: { listingId: '555000000006' } }]
      },
      inventoryItems: {
        'OP-OLD-6': { sku: 'OP-OLD-6', condition: 'USED_GOOD', product: { title: 'Push Item' } }
      }
    });
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/push-sku', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: 'item-push', sku: 'OP-NEW-6' })
      });
      const res = await pushSkuPost({ request: req, env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.inventory_sku, 'OP-NEW-6');

      const row = db._raw.prepare('SELECT sku, ebay_inventory_sku FROM auction_items WHERE id = ?').get('item-push');
      assert.equal(row.ebay_inventory_sku, 'OP-NEW-6');
      assert.equal(row.sku, 'OP-OLD-6', 'Migration and SKU persistence must never rewrite auction_items.sku');
    } finally {
      stub.restore();
    }
  });

  test('push-sku returns 409 when the target SKU belongs to another eBay listing', async () => {
    insertItem(db, { id: 'item-push-conflict', sku: 'OP-OWN-7', listingId: '555000000007' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-OWN-7': [{ offerId: 'OFFER-OWN7', sku: 'OP-OWN-7', listing: { listingId: '555000000007' } }],
        'OP-TAKEN-7': [{ offerId: 'OFFER-OTHER7', sku: 'OP-TAKEN-7', listing: { listingId: '777777777778' } }]
      },
      inventoryItems: {
        'OP-OWN-7': { sku: 'OP-OWN-7', condition: 'USED_GOOD', product: { title: 'Owned Item 7' } }
      }
    });
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/push-sku', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: 'item-push-conflict', sku: 'OP-TAKEN-7' })
      });
      const res = await pushSkuPost({ request: req, env });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.match(body.error, /already used by another eBay listing/);
      const row = db._raw.prepare('SELECT ebay_inventory_sku FROM auction_items WHERE id = ?').get('item-push-conflict');
      assert.equal(row.ebay_inventory_sku, null, 'ebay_inventory_sku must not change on conflict');
    } finally {
      stub.restore();
    }
  });

  const policyStub = ({ url }) => {
    if (url.includes('/sell/account/v1/fulfillment_policy')) {
      return jsonResponse({
        fulfillmentPolicies: [{
          fulfillmentPolicyId: 'FP_FREE',
          name: 'Free Shipping',
          categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }],
          shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ freeShipping: true, shippingCost: { value: '0.00' } }] }]
        }]
      });
    }
    if (url.includes('/sell/account/v1/return_policy')) {
      return jsonResponse({ returnPolicies: [{ returnPolicyId: 'RP_30', name: '30 Day Returns', categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }] }] });
    }
    if (url.includes('/sell/account/v1/payment_policy')) {
      return jsonResponse({ paymentPolicies: [{ paymentPolicyId: 'PP_MP', name: 'Managed Payments', immediatePay: true, categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }] }] });
    }
    return null;
  };

  test('createEbayListing returns 409 when the SKU is already owned by another eBay listing', async () => {
    const stub = stubEbayRest({
      offersBySku: {
        'OP-CONFLICT-8': [{ offerId: 'OFFER-8', sku: 'OP-CONFLICT-8', listing: { listingId: '888888888888' } }]
      },
      extra: policyStub
    });
    try {
      await assert.rejects(
        async () => createEbayListing(env, 'token', {
          title: 'SKU Conflict Item',
          price: 12.5,
          sku: 'OP-CONFLICT-8',
          categoryId: '213',
          imageUrl: 'https://i.ebayimg.com/images/g/conflict/s-l1600.jpg'
        }),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'EBAY_SKU_CONFLICT');
          assert.match(err.message, /already used by another eBay listing/);
          return true;
        }
      );
      assert.equal(
        stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/')).length,
        0,
        'Must not overwrite the inventory item owned by another listing'
      );
    } finally {
      stub.restore();
    }
  });

  test('unmigrated listing revise throws 409 EBAY_LISTING_NOT_MIGRATED with zero Trading calls', async () => {
    insertItem(db, { id: 'item-fallback', sku: 'OP-FALLBACK', listingId: '555000000009' });
    const stub = stubEbayRest({
      offersBySku: {},
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'FAILURE',
        message: 'Auction format listings cannot be migrated',
        sku: null,
        offerId: null
      }))
    });
    try {
      await assert.rejects(
        async () => reviseEbayListing(env, 'token', '555000000009', { title: 'Auction Item', price: 10 }),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'EBAY_LISTING_NOT_MIGRATED');
          return true;
        }
      );
      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Trading XML must never be called');
    } finally {
      stub.restore();
    }
  });

  test('unmigrated listing price update throws an actionable 409 when no Sell Inventory offer exists', async () => {
    insertItem(db, { id: 'item-price-unmigrated', sku: 'OP-PRICE-UNMIG', listingId: '555000000010' });
    const stub = stubEbayRest({
      offersBySku: {},
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'FAILURE',
        message: 'Variation listings cannot be migrated',
        sku: null,
        offerId: null
      }))
    });
    try {
      await assert.rejects(
        async () => updateEbayListingPrice(env, 'token', '555000000010', 20),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'EBAY_LISTING_NOT_MIGRATED');
          return true;
        }
      );
      assert.equal(stub.calls.filter(c => c.method === 'PUT').length, 0);
      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Trading XML must never be called');
    } finally {
      stub.restore();
    }
  });

});

describe('POST /api/ebay/migrate-listings', () => {
  let db;
  let env;
  let cookie;

  beforeEach(async () => {
    const fixture = await buildFixture(WRITE_SCOPES);
    db = fixture.db;
    env = fixture.env;
    cookie = fixture.cookie;
  });

  function postMigrate(body) {
    return new Request('https://techtrekgt.com/outpost/api/ebay/migrate-listings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body || {})
    });
  }

  test('dry_run classifies candidates without mutating eBay', async () => {
    insertItem(db, { id: 'mig-1', sku: 'OP-MIG-1', listingId: '110000000001' });
    insertItem(db, { id: 'mig-2', sku: 'OP-MIG-2', listingId: '110000000002' });
    insertItem(db, { id: 'mig-already', sku: 'OP-MIG-3', listingId: '110000000003' });
    insertItem(db, { id: 'mig-child', sku: null, listingId: null, bundleParentId: 'mig-1' });
    insertItem(db, { id: 'mig-unlisted', sku: 'OP-MIG-4', listingId: '110000000004', status: 'Available' });
    insertItem(db, { id: 'mig-done', sku: 'OP-MIG-5', listingId: '110000000005', offerId: 'OFFER-EXIST' });

    const stub = stubEbayRest({
      offersBySku: {
        'OP-MIG-3': [{ offerId: 'OFFER-3', sku: 'OP-MIG-3', listing: { listingId: '110000000003' } }]
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({ dry_run: true }), env });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.success, true);
      assert.equal(body.dry_run, true);
      assert.equal(body.total, 3, 'Only listed non-bundle rows without an offer are candidates');
      assert.equal(body.already_migrated, 1);
      assert.equal(body.migratable, 2);
      assert.equal(body.failed, 0);

      const byListing = Object.fromEntries(body.results.map(r => [r.listing_id, r.status]));
      assert.equal(byListing['110000000003'], 'already_migrated');
      assert.equal(byListing['110000000001'], 'migratable');
      assert.equal(byListing['110000000002'], 'migratable');
      assert.equal(byListing['110000000004'], undefined, 'Unlisted items are excluded');
      assert.equal(byListing['110000000005'], undefined, 'Items with a recorded offer are excluded');

      assert.equal(stub.calls.filter(c => c.method !== 'GET').length, 0, 'dry_run must not mutate eBay');
      assert.equal(stub.calls.filter(c => c.url.includes('/bulk_migrate_listing')).length, 0);

      const row = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'mig-1'").get();
      assert.equal(row.ebay_offer_id, null, 'dry_run must not write offer state to D1');

      const hist = db._raw.prepare("SELECT sync_type, status, details, items_total, items_synced FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").all();
      assert.equal(hist.length, 1);
      assert.equal(hist[0].status, 'success');
      assert.equal(hist[0].items_total, 3);
      assert.equal(hist[0].items_synced, 1);
      assert.match(hist[0].details, /"dry_run":true/);
    } finally {
      stub.restore();
    }
  });

  test('live mode migrates seven listings in 5-item batches and persists offer state', async () => {
    for (let i = 1; i <= 7; i++) {
      insertItem(db, {
        id: `live-${i}`,
        sku: `OP-LIVE-${i}`,
        listingId: `12000000000${i}`
      });
    }
    const stub = stubEbayRest({
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'SUCCESS',
        sku: `NEWSKU-${listingId}`,
        offerId: `OFFER-${listingId}`
      }))
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.dry_run, false);
      assert.equal(body.total, 7);
      assert.equal(body.migrated, 7);
      assert.equal(body.already_migrated, 0);
      assert.equal(body.failed, 0);

      const bulkCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.equal(bulkCalls.length, 2, 'Seven listings must be migrated in two batches');
      assert.equal(bulkCalls[0].body.requests.length, 5);
      assert.equal(bulkCalls[1].body.requests.length, 2);

      const row = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku, ebay_offer_synced_at FROM auction_items WHERE id = 'live-1'").get();
      assert.equal(row.sku, 'OP-LIVE-1', 'Migration must never rewrite auction_items.sku');
      assert.equal(row.ebay_offer_id, 'OFFER-120000000001');
      assert.equal(row.ebay_inventory_sku, 'NEWSKU-120000000001');
      assert.ok(row.ebay_offer_synced_at, 'ebay_offer_synced_at must be stamped');

      const remaining = db._raw.prepare("SELECT COUNT(*) AS c FROM auction_items WHERE id LIKE 'live-%' AND (ebay_offer_id IS NULL OR ebay_offer_id = '')").get();
      assert.equal(remaining.c, 0);

      const hist = db._raw.prepare("SELECT status, items_total, items_synced, items_failed, error_message FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'success');
      assert.equal(hist.items_total, 7);
      assert.equal(hist.items_synced, 7);
      assert.equal(hist.items_failed, 0);
      assert.equal(hist.error_message, null);

      const settings = db._raw.prepare('SELECT COUNT(*) AS c FROM outpost_sync_settings WHERE last_ebay_sync_at IS NOT NULL').get();
      assert.equal(settings.c, 0, 'Migration job must never stamp last_ebay_sync_at');
    } finally {
      stub.restore();
    }
  });

  test('partial failures log failed listings and keep last_ebay_sync_at untouched', async () => {
    for (let i = 1; i <= 6; i++) {
      insertItem(db, {
        id: `partial-${i}`,
        sku: `OP-PART-${i}`,
        listingId: `13000000000${i}`
      });
    }
    const stub = stubEbayRest({
      offersBySku: {
        'OP-PART-5': [{ offerId: 'OFFER-ALREADY', sku: 'OP-PART-5', listing: { listingId: '130000000005' } }]
      },
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => {
        if (['130000000001', '130000000002', '130000000003'].includes(listingId)) {
          return { listingId, status: 'SUCCESS', sku: `MIG-${listingId}`, offerId: `OFFER-${listingId}` };
        }
        if (listingId === '130000000004') {
          return { listingId, status: 'FAILURE', message: 'Auction format listing is not eligible for migration' };
        }
        if (listingId === '130000000005') {
          return { listingId, status: 'FAILURE', message: 'Listing is already migrated to an inventory offer' };
        }
        return { listingId, status: 'FAILURE', message: 'Variation listing is not eligible for migration' };
      })
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.total, 6);
      assert.equal(body.migrated, 3);
      assert.equal(body.already_migrated, 1, 'A rejected listing with an existing offer counts as idempotent success');
      assert.equal(body.failed, 2);

      const failed = body.results.filter(r => r.status === 'FAILURE').map(r => r.listing_id).sort();
      assert.deepEqual(failed, ['130000000004', '130000000006']);

      const failedRow = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'partial-4'").get();
      assert.equal(failedRow.ebay_offer_id, null, 'Failed listings must not receive a partial offer state');
      const alreadyRow = db._raw.prepare("SELECT ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'partial-5'").get();
      assert.equal(alreadyRow.ebay_offer_id, 'OFFER-ALREADY');
      assert.equal(alreadyRow.ebay_inventory_sku, 'OP-PART-5');

      const hist = db._raw.prepare("SELECT status, items_total, items_synced, items_failed, error_message, details FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'partial');
      assert.equal(hist.items_total, 6);
      assert.equal(hist.items_synced, 4);
      assert.equal(hist.items_failed, 2);
      assert.match(hist.error_message, /2 of 6 legacy listings could not be migrated/);
      assert.match(hist.details, /Auction format listing is not eligible for migration/);

      const settings = db._raw.prepare('SELECT COUNT(*) AS c FROM outpost_sync_settings WHERE last_ebay_sync_at IS NOT NULL').get();
      assert.equal(settings.c, 0, 'Partial migration runs must never advance last_ebay_sync_at');
    } finally {
      stub.restore();
    }
  });

  test('batch-level HTTP 409 recovers existing offers by candidate SKU as already_migrated', async () => {
    insertItem(db, { id: 'conf-1', sku: 'OP-CONF-1', listingId: '150000000001' });
    insertItem(db, { id: 'conf-2', sku: 'OP-CONF-2', listingId: '150000000002' });
    insertItem(db, { id: 'conf-3', sku: 'OP-CONF-3', listingId: '150000000003' });
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('150000000003', ?, 'OP-CONF-CACHE-3', 'Cached Listing 3')
    `).run(USER_ID);

    const stub = stubEbayRest({
      offersBySku: {
        'OP-CONF-1': [{ offerId: 'OFFER-CONF-1', sku: 'OP-CONF-1', listing: { listingId: '150000000001' } }],
        'OP-CONF-ERR-2': [{ offerId: 'OFFER-CONF-2', sku: 'OP-CONF-ERR-2', listing: { listingId: '150000000002' } }],
        'OP-CONF-CACHE-3': [{ offerId: 'OFFER-CONF-3', sku: 'OP-CONF-CACHE-3', listing: { listingId: '150000000003' } }]
      },
      extra: ({ method, url }) => {
        if (method === 'POST' && url.includes('/sell/inventory/v1/bulk_migrate_listing')) {
          return jsonResponse({
            errors: [{
              errorId: 25002,
              message: 'Listing is already migrated to an inventory offer',
              parameters: [{ name: 'SKU', value: 'OP-CONF-ERR-2' }]
            }]
          }, 409);
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.total, 3);
      assert.equal(body.migrated, 0);
      assert.equal(body.already_migrated, 3, 'All 409 listings must recover as already migrated');
      assert.equal(body.failed, 0);
      assert.equal(body.results.every(r => r.status === 'ALREADY_MIGRATED'), true);

      const bulkCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.equal(bulkCalls.length, 1, 'Batch-level 409 must not abort or re-send the chunk');
      const offerCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/offer?'));
      assert.equal(offerCalls.every(c => new URL(c.url).searchParams.get('sku')), true, 'getOffers must always pass sku');
      assert.equal(offerCalls.some(c => c.url.includes('listing_id')), false, 'getOffers must never pass listing_id');

      const row1 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku, ebay_offer_synced_at FROM auction_items WHERE id = 'conf-1'").get();
      assert.equal(row1.sku, 'OP-CONF-1');
      assert.equal(row1.ebay_offer_id, 'OFFER-CONF-1');
      assert.equal(row1.ebay_inventory_sku, 'OP-CONF-1');
      assert.ok(row1.ebay_offer_synced_at, 'ebay_offer_synced_at must be stamped');

      const row2 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'conf-2'").get();
      assert.equal(row2.sku, 'OP-CONF-2', 'Recovery must never rewrite auction_items.sku');
      assert.equal(row2.ebay_offer_id, 'OFFER-CONF-2');
      assert.equal(row2.ebay_inventory_sku, 'OP-CONF-ERR-2', 'Must persist the matched offer SKU');

      const row3 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'conf-3'").get();
      assert.equal(row3.sku, 'OP-CONF-3');
      assert.equal(row3.ebay_offer_id, 'OFFER-CONF-3');
      assert.equal(row3.ebay_inventory_sku, 'OP-CONF-CACHE-3', 'Must fall back to the ebay_active_listings SKU');

      const hist = db._raw.prepare("SELECT status, items_synced, items_failed FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'success');
      assert.equal(hist.items_synced, 3);
      assert.equal(hist.items_failed, 0);
    } finally {
      stub.restore();
    }
  });

  test('mixed 207/409 batch keeps 200 migrations and recovers the 409 items', async () => {
    insertItem(db, { id: 'mix-1', sku: 'OP-MIX-1', listingId: '160000000001' });
    insertItem(db, { id: 'mix-2', sku: 'OP-MIX-2', listingId: '160000000002' });
    const stub = stubEbayRest({
      offersBySku: {
        'OP-MIX-1-MIGRATED': [{ offerId: 'OFFER-MIX-1', sku: 'OP-MIX-1-MIGRATED', listing: { listingId: '160000000001' } }],
        'OP-MIX-2-EXISTING': [{ offerId: 'OFFER-MIX-2', sku: 'OP-MIX-2-EXISTING', listing: { listingId: '160000000002' } }]
      },
      extra: ({ method, url }) => {
        if (method === 'POST' && url.includes('/sell/inventory/v1/bulk_migrate_listing')) {
          return jsonResponse({
            responses: [
              { listingId: '160000000001', statusCode: 200, inventoryItems: [{ sku: 'OP-MIX-1-MIGRATED' }] },
              {
                listingId: '160000000002',
                statusCode: 409,
                inventoryItems: [{ sku: 'OP-MIX-2-EXISTING' }],
                errors: [{ errorId: 25004, message: 'The listing is already migrated' }]
              }
            ]
          }, 207);
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.total, 2);
      assert.equal(body.migrated, 1, 'The 200 listing must still be persisted as migrated');
      assert.equal(body.already_migrated, 1);
      assert.equal(body.failed, 0);

      const byListing = Object.fromEntries(body.results.map(r => [r.listing_id, r.status]));
      assert.equal(byListing['160000000001'], 'SUCCESS');
      assert.equal(byListing['160000000002'], 'ALREADY_MIGRATED');

      const row1 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'mix-1'").get();
      assert.equal(row1.sku, 'OP-MIX-1');
      assert.equal(row1.ebay_offer_id, 'OFFER-MIX-1');
      assert.equal(row1.ebay_inventory_sku, 'OP-MIX-1-MIGRATED');

      const row2 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'mix-2'").get();
      assert.equal(row2.sku, 'OP-MIX-2');
      assert.equal(row2.ebay_offer_id, 'OFFER-MIX-2');
      assert.equal(row2.ebay_inventory_sku, 'OP-MIX-2-EXISTING');
    } finally {
      stub.restore();
    }
  });

  test('unrecoverable 409 logs the eBay error details and marks failed without crashing the batch', async () => {
    insertItem(db, { id: 'unrec-1', sku: 'OP-UNREC-1', listingId: '170000000001' });
    insertItem(db, { id: 'unrec-2', sku: 'OP-UNREC-2', listingId: '170000000002' });
    const stub = stubEbayRest({
      offersBySku: {},
      extra: ({ method, url }) => {
        if (method === 'POST' && url.includes('/sell/inventory/v1/bulk_migrate_listing')) {
          return jsonResponse({
            responses: [
              {
                listingId: '170000000001',
                statusCode: 409,
                errors: [{
                  errorId: 25002,
                  message: 'Listing is already migrated',
                  longMessage: 'Variation listing 170000000001 is already migrated without an offer'
                }]
              },
              {
                listingId: '170000000002',
                statusCode: 409,
                errors: [{ errorId: 25003, message: 'Listing conflict could not be resolved' }]
              }
            ]
          }, 409);
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.total, 2);
      assert.equal(body.migrated, 0);
      assert.equal(body.already_migrated, 0);
      assert.equal(body.failed, 2);

      const failedResult = body.results.find(r => r.listing_id === '170000000001');
      assert.equal(failedResult.status, 'FAILURE');
      assert.equal(failedResult.status_code, 409);
      assert.match(failedResult.message, /25002/);
      assert.match(failedResult.message, /already migrated without an offer/);

      const rows = db._raw.prepare("SELECT ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id IN ('unrec-1', 'unrec-2')").all();
      assert.equal(rows.every(r => r.ebay_offer_id === null && r.ebay_inventory_sku === null), true);

      const hist = db._raw.prepare("SELECT status, items_failed FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'failed');
      assert.equal(hist.items_failed, 2);
    } finally {
      stub.restore();
    }
  });

  test('HTTP 400 from bulk_migrate_listing surfaces per-entry and top-level eBay error details', async () => {
    insertItem(db, { id: 'err-1', sku: 'OP-ERR-1', listingId: '180000000001' });
    insertItem(db, { id: 'err-2', sku: 'OP-ERR-2', listingId: '180000000002' });
    const stub = stubEbayRest({
      offersBySku: {},
      extra: ({ method, url }) => {
        if (method === 'POST' && url.includes('/sell/inventory/v1/bulk_migrate_listing')) {
          return jsonResponse({
            responses: [
              {
                listingId: '180000000001',
                statusCode: 400,
                errors: [{
                  errorId: 25002,
                  domain: 'API_INVENTORY',
                  subdomain: 'Inventory',
                  category: 'REQUEST',
                  message: 'Listing cannot be migrated',
                  longMessage: 'Auction format listing 180000000001 cannot be migrated to an inventory offer',
                  parameters: [{ name: 'listingId', value: '180000000001' }]
                }]
              }
            ],
            errors: [{
              errorId: 25003,
              domain: 'API_INVENTORY',
              category: 'REQUEST',
              message: 'Bulk migration rejected',
              longMessage: 'One or more listings in the request could not be processed',
              parameters: [{ name: 'listingId', value: '180000000002' }]
            }]
          }, 400);
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.failed, 2);
      assert.equal(body.migrated, 0);

      const first = body.results.find(r => r.listing_id === '180000000001');
      assert.equal(first.status, 'FAILURE');
      assert.equal(first.status_code, 400);
      assert.match(first.message, /25002/);
      assert.match(first.message, /Auction format listing 180000000001 cannot be migrated/);
      assert.match(first.message, /listingId=180000000001/);
      assert.doesNotMatch(first.message, /eBay POST request failed \(400\)/);
      assert.equal(first.ebay_errors.length, 2);
      assert.deepEqual(
        first.ebay_errors.map(e => ({
          errorId: e.errorId,
          message: e.message,
          longMessage: e.longMessage,
          parameters: e.parameters
        })),
        [
          {
            errorId: 25002,
            message: 'Listing cannot be migrated',
            longMessage: 'Auction format listing 180000000001 cannot be migrated to an inventory offer',
            parameters: [{ name: 'listingId', value: '180000000001' }]
          },
          {
            errorId: 25003,
            message: 'Bulk migration rejected',
            longMessage: 'One or more listings in the request could not be processed',
            parameters: [{ name: 'listingId', value: '180000000002' }]
          }
        ]
      );

      const second = body.results.find(r => r.listing_id === '180000000002');
      assert.equal(second.status, 'FAILURE');
      assert.equal(second.status_code, 400);
      assert.match(second.message, /25003/);
      assert.match(second.message, /One or more listings in the request could not be processed/);
      assert.doesNotMatch(second.message, /eBay POST request failed \(400\)/);
      assert.equal(second.ebay_errors[0].errorId, 25003);

      const rows = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id IN ('err-1', 'err-2')").all();
      assert.equal(rows.every(r => r.ebay_offer_id === null), true, 'Failed migrations must not write offer state');
    } finally {
      stub.restore();
    }
  });

  test('listing_id body filter targets a single listing only', async () => {
    insertItem(db, { id: 'single-1', sku: 'OP-SINGLE-1', listingId: '336816268836' });
    insertItem(db, { id: 'single-2', sku: 'OP-SINGLE-2', listingId: '336816268837' });
    const stub = stubEbayRest({
      offersBySku: {},
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'SUCCESS',
        sku: `SKU-${listingId}`,
        offerId: `OFFER-${listingId}`
      }))
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({ dry_run: false, listing_id: '336816268836' }), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.total, 1);
      assert.equal(body.migrated, 1);
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].listing_id, '336816268836');

      const bulkCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.equal(bulkCalls.length, 1);
      assert.deepEqual(bulkCalls[0].body.requests, [{ listingId: '336816268836' }]);

      const targeted = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'single-1'").get();
      assert.equal(targeted.ebay_offer_id, 'OFFER-336816268836');
      const untouched = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'single-2'").get();
      assert.equal(untouched.ebay_offer_id, null, 'Other listings must not be touched');
    } finally {
      stub.restore();
    }
  });

  test('proactive SKU adoption links an existing offer without calling bulk_migrate_listing and checkpoints D1', async () => {
    insertItem(db, { id: 'adopt-1', sku: 'OP-ADOPT-1', listingId: '190000000001' });
    insertItem(db, { id: 'adopt-2', sku: 'OP-ADOPT-2', listingId: '190000000002' });
    db._raw.prepare("UPDATE auction_items SET created_at = '2026-01-01T00:00:00Z' WHERE id = 'adopt-1'").run();
    db._raw.prepare("UPDATE auction_items SET created_at = '2026-01-01T00:00:01Z' WHERE id = 'adopt-2'").run();

    let firstPersistedBeforeSecondLookup = false;
    const stub = stubEbayRest({
      offersBySku: {
        'OP-ADOPT-1': [{ offerId: 'OFFER-ADOPT-1', sku: 'OP-ADOPT-1', listing: { listingId: '190000000001' } }]
      },
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'SUCCESS',
        sku: 'OP-ADOPT-2',
        offerId: 'OFFER-BULK-2'
      })),
      extra: ({ method, url }) => {
        if (method === 'GET' && url.includes('/sell/inventory/v1/offer?')) {
          const sku = new URL(url).searchParams.get('sku');
          if (sku === 'OP-ADOPT-2') {
            const row = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'adopt-1'").get();
            firstPersistedBeforeSecondLookup = row?.ebay_offer_id === 'OFFER-ADOPT-1';
          }
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.total, 2);
      assert.equal(body.already_migrated, 1);
      assert.equal(body.migrated, 1);
      assert.equal(body.failed, 0);
      assert.equal(firstPersistedBeforeSecondLookup, true, 'Adopted offer must be checkpointed to D1 before the next candidate lookup');

      const bulkCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing'));
      assert.equal(bulkCalls.length, 1);
      assert.deepEqual(bulkCalls[0].body.requests, [{ listingId: '190000000002' }], 'Adopted listing must not be sent to bulk_migrate_listing');

      const offerCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/offer?'));
      assert.equal(offerCalls.every(c => new URL(c.url).searchParams.get('sku')), true, 'getOffers must always pass sku');
      assert.equal(offerCalls.some(c => c.url.includes('listing_id')), false, 'getOffers must never pass listing_id');

      const row1 = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku, ebay_offer_synced_at FROM auction_items WHERE id = 'adopt-1'").get();
      assert.equal(row1.sku, 'OP-ADOPT-1', 'Adoption must never rewrite auction_items.sku');
      assert.equal(row1.ebay_offer_id, 'OFFER-ADOPT-1');
      assert.equal(row1.ebay_inventory_sku, 'OP-ADOPT-1');
      assert.ok(row1.ebay_offer_synced_at, 'ebay_offer_synced_at must be stamped');
    } finally {
      stub.restore();
    }
  });

  test('mid-run chunk failure still preserves D1 writes from earlier completed chunks', async () => {
    for (let i = 1; i <= 7; i++) {
      insertItem(db, { id: `chunk-${i}`, sku: `OP-CHUNK-${i}`, listingId: `20000000000${i}` });
      db._raw.prepare('UPDATE auction_items SET created_at = ? WHERE id = ?').run(`2026-01-0${i}T00:00:00Z`, `chunk-${i}`);
    }
    let bulkCallCount = 0;
    let persistedBeforeSecondChunk = 0;
    const stub = stubEbayRest({
      offersBySku: {},
      extra: ({ method, url, body }) => {
        if (method === 'POST' && url.includes('/sell/inventory/v1/bulk_migrate_listing')) {
          bulkCallCount += 1;
          if (bulkCallCount === 1) {
            const listingIds = (body?.requests || []).map(r => String(r.listingId));
            return jsonResponse({
              responses: listingIds.map(listingId => ({
                listingId,
                status: 'SUCCESS',
                statusCode: 200,
                sku: `MIG-${listingId}`,
                offerId: `OFFER-${listingId}`
              }))
            });
          }
          persistedBeforeSecondChunk = db._raw.prepare(
            "SELECT COUNT(*) AS c FROM auction_items WHERE id LIKE 'chunk-%' AND ebay_offer_id IS NOT NULL"
          ).get().c;
          return jsonResponse({
            errors: [{
              errorId: 25002,
              message: 'Bulk migration failed for this chunk',
              parameters: [{ name: 'listingId', value: '200000000006' }]
            }]
          }, 400);
        }
        return null;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(bulkCallCount, 2, 'Seven listings must run as 5-item then 2-item chunks');
      assert.equal(persistedBeforeSecondChunk, 5, 'First chunk writes must be committed before the second chunk runs');
      assert.equal(body.migrated, 5);
      assert.equal(body.failed, 2);

      const persisted = db._raw.prepare("SELECT COUNT(*) AS c FROM auction_items WHERE id LIKE 'chunk-%' AND ebay_offer_id IS NOT NULL").get().c;
      assert.equal(persisted, 5);
      const failedRow = db._raw.prepare("SELECT ebay_offer_id FROM auction_items WHERE id = 'chunk-6'").get();
      assert.equal(failedRow.ebay_offer_id, null);
    } finally {
      stub.restore();
    }
  });

  test('returns 403 EBAY_WRITE_SCOPE_REQUIRED without sell.inventory write scope', async () => {
    const fixture = await buildFixture(READONLY_SCOPES);
    insertItem(fixture.db, { id: 'scope-1', sku: 'OP-SCOPE-1', listingId: '140000000001' });

    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected eBay call');
    };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/migrate-listings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fixture.cookie },
        body: JSON.stringify({ dry_run: true })
      });
      const res = await migrateListingsPost({ request: req, env: fixture.env });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.code, 'EBAY_WRITE_SCOPE_REQUIRED');
      assert.equal(fetchCalls, 0, 'No eBay call may run without the write scope');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('dry_run flags listings cached with no eBay SKU and counts them', async () => {
    insertItem(db, { id: 'nosku-1', sku: 'OP-NOSKU-1', listingId: '210000000001' });
    insertItem(db, { id: 'nosku-2', sku: 'OP-NOSKU-2', listingId: '210000000002' });
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('210000000001', ?, NULL, 'Legacy Listing Without Custom Label')
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('210000000002', ?, 'OP-NOSKU-2', 'Legacy Listing With Custom Label')
    `).run(USER_ID);

    const stub = stubEbayRest({ offersBySku: {} });
    try {
      const res = await migrateListingsPost({ request: postMigrate({ dry_run: true }), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.dry_run, true);
      assert.equal(body.total, 2);
      assert.equal(body.migratable, 2);
      assert.equal(body.missing_ebay_sku_count, 1);

      const byListing = Object.fromEntries(body.results.map(r => [r.listing_id, r]));
      assert.equal(byListing['210000000001'].missing_ebay_sku, true);
      assert.equal(byListing['210000000002'].missing_ebay_sku, false);
      assert.equal(stub.calls.filter(c => c.method !== 'GET').length, 0, 'dry_run must not mutate eBay');
    } finally {
      stub.restore();
    }
  });

  test('live mode sends a listing cached with no eBay SKU straight to bulk_migrate_listing with zero Trading calls', async () => {
    insertItem(db, { id: 'stamp-1', sku: 'OP-STAMP-1', listingId: '220000000001' });
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('220000000001', ?, NULL, 'Legacy Listing Without Custom Label')
    `).run(USER_ID);

    const stub = stubEbayRest({
      offersBySku: {},
      bulkMigrate: ({ listingIds }) => listingIds.map(listingId => ({
        listingId,
        status: 'SUCCESS',
        sku: 'OP-STAMP-1',
        offerId: 'OFFER-STAMP-1'
      }))
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.migrated, 1);
      assert.equal(body.failed, 0);
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].status, 'SUCCESS');
      assert.equal(body.results[0].sku_backfilled, undefined, 'No SKU backfill step exists anymore');

      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Zero Trading XML calls');
      assert.equal(stub.calls.filter(c => c.url.includes('/sell/inventory/v1/bulk_migrate_listing')).length, 1, 'One bulk_migrate_listing call');

      const row = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'stamp-1'").get();
      assert.equal(row.sku, 'OP-STAMP-1', 'Migration must never rewrite auction_items.sku');
      assert.equal(row.ebay_offer_id, 'OFFER-STAMP-1');
      assert.equal(row.ebay_inventory_sku, 'OP-STAMP-1');
    } finally {
      stub.restore();
    }
  });

  test('errorId 25002 from bulk_migrate_listing returns Seller Hub guidance with no retry and zero Trading calls', async () => {
    insertItem(db, { id: 'retry-1', sku: 'OP-RETRY-1', listingId: '230000000001' });
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('230000000001', ?, 'STALE-CACHE-SKU', 'Stale Cache Listing')
    `).run(USER_ID);

    let bulkCalls = 0;
    const stub = stubEbayRest({
      offersBySku: {},
      extra: ({ method, url, body }) => {
        if (method !== 'POST' || !url.includes('/sell/inventory/v1/bulk_migrate_listing')) return null;
        bulkCalls += 1;
        const requested = (body?.requests || []).map(r => String(r.listingId));
        return jsonResponse({
          responses: requested.map(listingId => ({
            listingId,
            statusCode: 400,
            errors: [{
              errorId: 25002,
              message: 'The listing SKU cannot be null or empty',
              longMessage: 'The listing SKU cannot be null or empty for this listing',
              parameters: [{ name: 'listingId', value: listingId }]
            }]
          }))
        }, 400);
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.migrated, 0);
      assert.equal(body.already_migrated, 0);
      assert.equal(body.failed, 1);
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].status, 'FAILURE');
      assert.match(body.results[0].message, /Custom Label SKU in eBay Seller Hub/);
      assert.match(body.results[0].message, /25002/);

      assert.equal(bulkCalls, 1, 'A 25002 rejection must not be retried');
      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Zero Trading XML calls');

      const row = db._raw.prepare("SELECT sku, ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'retry-1'").get();
      assert.equal(row.sku, 'OP-RETRY-1', 'Migration must never rewrite auction_items.sku');
      assert.equal(row.ebay_offer_id, null);
      assert.equal(row.ebay_inventory_sku, null);

      const hist = db._raw.prepare("SELECT status, items_synced, items_failed FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'failed');
      assert.equal(hist.items_synced, 0);
      assert.equal(hist.items_failed, 1);
    } finally {
      stub.restore();
    }
  });


  test('live mode counts a post-timeout recovered offer as migrated with a clean success message', async () => {
    insertItem(db, { id: 'timeout-1', sku: 'OP-TIMEOUT-1', listingId: '250000000001' });
    db._raw.prepare(`
      INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title)
      VALUES ('250000000001', ?, 'OP-TIMEOUT-1', 'Timeout Listing')
    `).run(USER_ID);

    const offersBySku = {};
    let bulkCalls = 0;
    const stub = stubEbayRest({
      offersBySku,
      extra: ({ method, url }) => {
        if (method !== 'POST' || !url.includes('/sell/inventory/v1/bulk_migrate_listing')) return null;
        bulkCalls += 1;
        // eBay creates the offer even though the response never arrives before the timeout.
        offersBySku['OP-TIMEOUT-1'] = [{ offerId: 'OFFER-TIMEOUT-1', sku: 'OP-TIMEOUT-1', listing: { listingId: '250000000001' } }];
        const timeoutErr = new Error('The operation timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
    });
    try {
      const res = await migrateListingsPost({ request: postMigrate({}), env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.migrated, 1, 'A post-timeout recovery counts as migrated');
      assert.equal(body.already_migrated, 0, 'A post-timeout recovery is not a proactive adoption');
      assert.equal(body.failed, 0);
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].status, 'MIGRATED');
      assert.equal(body.results[0].message, 'Migrated (verified via post-timeout offer lookup)');
      assert.equal(/timed out/i.test(body.results[0].message), false, 'The raw timeout message must not leak into the result');
      assert.equal(body.results[0].offer_id, 'OFFER-TIMEOUT-1');

      const row = db._raw.prepare("SELECT ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = 'timeout-1'").get();
      assert.equal(row.ebay_offer_id, 'OFFER-TIMEOUT-1');
      assert.equal(row.ebay_inventory_sku, 'OP-TIMEOUT-1');

      assert.equal(stub.calls.filter(c => c.url.includes('ws/api.dll')).length, 0, 'Zero Trading XML calls');
      assert.equal(bulkCalls, 1, 'bulk_migrate_listing must have been called once');

      const hist = db._raw.prepare("SELECT status, items_synced, items_failed FROM outpost_sync_history WHERE sync_type = 'ebay_migration'").get();
      assert.equal(hist.status, 'success');
      assert.equal(hist.items_synced, 1);
      assert.equal(hist.items_failed, 0);
    } finally {
      stub.restore();
    }
  });
});

describe('Phase 2C D1 migration 0020 column checks', () => {
  test('auction_items adds ebay_offer_id, ebay_inventory_sku, ebay_offer_synced_at with partial indexes', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(auctionSchema);
    const columns = db.prepare("SELECT name FROM pragma_table_info('auction_items')").all().map(r => r.name);
    assert.ok(columns.includes('ebay_offer_id'));
    assert.ok(columns.includes('ebay_inventory_sku'));
    assert.ok(columns.includes('ebay_offer_synced_at'));
    assert.ok(columns.length <= 100, `auction_items has ${columns.length} columns, close to the D1 100-column result cap`);

    const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'auction_items'").all();
    const offerIdx = indexes.find(i => i.name === 'idx_auction_items_ebay_offer');
    const skuIdx = indexes.find(i => i.name === 'idx_auction_items_ebay_inventory_sku');
    assert.ok(offerIdx, 'idx_auction_items_ebay_offer must exist');
    assert.ok(skuIdx, 'idx_auction_items_ebay_inventory_sku must exist');
    assert.match(offerIdx.sql, /WHERE ebay_offer_id IS NOT NULL/);
    assert.match(skuIdx.sql, /WHERE ebay_inventory_sku IS NOT NULL/);

    const settingsCols = db.prepare("SELECT name FROM pragma_table_info('outpost_sync_settings')").all().map(r => r.name);
    assert.equal(settingsCols.includes('ebay_merchant_location_key'), false, 'Merchant location key stays a constant, not a column');

    const migrationSql = fs.readFileSync(path.join(__dirname, '../migrations/0020_ebay_inventory_offer_state.sql'), 'utf8');
    assert.match(migrationSql, /ALTER TABLE auction_items ADD COLUMN ebay_offer_id TEXT;/);
    assert.match(migrationSql, /ALTER TABLE auction_items ADD COLUMN ebay_inventory_sku TEXT;/);
    assert.match(migrationSql, /ALTER TABLE auction_items ADD COLUMN ebay_offer_synced_at TEXT;/);
    assert.doesNotMatch(migrationSql, /DROP TABLE|DROP COLUMN|RENAME TO/i, 'Migration 0020 must stay additive only');
  });
});

