import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestPost as reviseItemPost } from '../functions/api/ebay/revise-item.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-revise-item-minimum-32-bytes-length';
const TEST_ENC_KEY = 'test-enc-key-revise-item-32-bytes-length-ok!';
const USER_ID = 'usr-rv-revise';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';
const READONLY_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';

const ITEM_ID = 'item-rv-0001';
const SKU = 'OP-RV-0001';
const OFFER_ID = '426197060011';
const LISTING_ID = '336796769215';
const LIVE_DESCRIPTION = '<p>Cert CU30128 CU30128</p><p>CU30128-CU30128</p>';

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

function makeLiveInventory() {
  return {
    sku: SKU,
    condition: 'NEW',
    conditionDescription: null,
    availability: { shipToLocationAvailability: { quantity: 1 } },
    packageWeightAndDimensions: { weight: { value: 1.5, unit: 'POUND' }, packageType: 'PACKAGE_THICK_ENVELOPE' },
    product: {
      title: 'Live Title Original',
      description: LIVE_DESCRIPTION,
      imageUrls: ['https://i.ebayimg.com/images/g/a.jpg'],
      aspects: {
        'Brand': ['Panini'],
        'Type': ['Sports Trading Card'],
        'Player/Athlete': ['Ronald Acuna Jr.'],
        'Certification Number': ['OLD-CERT']
      }
    }
  };
}

function makeLiveOffer(overrides = {}) {
  return {
    offerId: OFFER_ID,
    sku: SKU,
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    listing: {
      listingId: LISTING_ID,
      listingStatus: 'ACTIVE',
      soldQuantity: 0,
      listedQuantity: 1
    },
    listingDescription: LIVE_DESCRIPTION,
    availableQuantity: 1,
    categoryId: '261328',
    pricingSummary: { price: { value: '225.0', currency: 'USD' } },
    listingPolicies: {
      fulfillmentPolicyId: 'fp-1',
      paymentPolicyId: 'pp-1',
      returnPolicyId: 'rp-1'
    },
    merchantLocationKey: 'outpost-default',
    listingDuration: 'GTC',
    ...overrides
  };
}

function stubEbayRest(overrides = {}) {
  const cfg = {
    inventory: makeLiveInventory(),
    offer: makeLiveOffer(),
    inventoryNotFound: false,
    offersMissing: false,
    inventoryPut: null,
    offerPut: null,
    browse: null,
    ...overrides
  };
  const calls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    let body = null;
    if (typeof init.body === 'string' && init.body.trim().startsWith('{')) {
      try { body = JSON.parse(init.body); } catch (_) { body = null; }
    }
    calls.push({ method, url: u, body });

    if (u.includes('/buy/browse/v1/')) {
      if (typeof cfg.browse === 'function') {
        const res = await cfg.browse({ method, url: u });
        if (res) return res;
      }
      return jsonResponse({
        itemId: `v1|${LISTING_ID}|0`,
        legacyItemId: LISTING_ID,
        title: cfg.inventory.product.title,
        price: { value: String(cfg.offer.pricingSummary.price.value), currency: 'USD' },
        condition: 'New',
        categoryId: cfg.offer.categoryId,
        localizedAspects: [{ name: 'Brand', value: 'Panini' }],
        itemWebUrl: `https://www.ebay.com/itm/${LISTING_ID}`
      });
    }
    if (u.includes('/sell/inventory/v1/offer?')) {
      const offers = cfg.offersMissing ? [] : [cfg.offer];
      return jsonResponse({ offers, total: offers.length });
    }
    if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
      if (typeof cfg.offerPut === 'function') {
        const res = await cfg.offerPut({ body, url: u });
        if (res) return res;
      }
      if (body) cfg.offer = { ...cfg.offer, ...body };
      return jsonResponse({});
    }
    if (u.includes('/publish')) {
      return jsonResponse({ listingId: '990000000001' });
    }
    if (u.includes('/sell/inventory/v1/inventory_item/')) {
      if (method === 'GET') {
        if (cfg.inventoryNotFound) {
          return jsonResponse({ errors: [{ errorId: 25713, message: 'Inventory item not found' }] }, 404);
        }
        return jsonResponse({ ...cfg.inventory, sku: SKU });
      }
      if (method === 'PUT') {
        if (typeof cfg.inventoryPut === 'function') {
          const res = await cfg.inventoryPut({ body, url: u });
          if (res) return res;
        }
        cfg.inventory = { ...body, sku: SKU };
        return jsonResponse(null, 204);
      }
    }
    throw new Error(`Unhandled fetch in revise-item stub: ${method} ${u}`);
  };

  return { calls, cfg, restore: () => { globalThis.fetch = originalFetch; } };
}

async function buildFixture(scopes = WRITE_SCOPES) {
  const db = createMockD1();
  db._raw.prepare(`
    INSERT INTO users (id, email, password_hash, name, token_version)
    VALUES (?, 'rv@techtrek.test', 'hash', 'Revise Item Seller', 1)
  `).run(USER_ID);

  const encAccess = await encryptToken('ebay-access-token-revise', TEST_ENC_KEY);
  const encRefresh = await encryptToken('ebay-refresh-token-revise', TEST_ENC_KEY);
  const futureExp = new Date(Date.now() + 7200 * 1000).toISOString();
  const farFuture = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

  db._raw.prepare(`
    INSERT INTO ebay_oauth_tokens (
      id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at
    ) VALUES ('tok-revise', ?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(USER_ID, encAccess, encRefresh, futureExp, farFuture, scopes);

  db._raw.prepare(`
    INSERT INTO auction_invoices (id, user_id, invoice_ref)
    VALUES ('inv-revise', ?, 'INV-REVISE')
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

function insertItem(db, overrides = {}) {
  const item = {
    id: ITEM_ID,
    status: 'Listed',
    listingId: LISTING_ID,
    offerId: OFFER_ID,
    inventorySku: SKU,
    attributes: JSON.stringify({ order_id: 'ORD-555', source: 'vinescout' }),
    ...overrides
  };
  db._raw.prepare(`
    INSERT INTO auction_items (
      id, user_id, invoice_id, item_name, sku, unit_price, true_total_cost,
      current_list_price, est_shipping_cost, platform_flat_fee, platform_fee_pct,
      status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, attributes,
      date_acquired, created_at
    ) VALUES (?, ?, 'inv-revise', ?, ?, 10, 10, 40, 0, 0, 0, ?, ?, ?, ?, ?, '2026-01-15', datetime('now'))
  `).run(
    item.id, USER_ID, `Item ${item.id}`, SKU, item.status,
    item.listingId, item.offerId, item.inventorySku, item.attributes
  );
  return item;
}

function insertActiveListing(db, { listingId = LISTING_ID, title = 'Live Title Original' } = {}) {
  db._raw.prepare(`
    INSERT INTO ebay_active_listings (ebay_listing_id, user_id, sku, title, price, quantity, status, synced_at)
    VALUES (?, ?, ?, ?, 225.0, 1, 'Active', datetime('now'))
  `).run(listingId, USER_ID, SKU, title);
}

function getItemRow(db, id = ITEM_ID) {
  return db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(id);
}

function postRevise(fixture, payload) {
  return reviseItemPost({
    request: new Request('https://techtrekgt.com/outpost/api/ebay/revise-item', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fixture.cookie },
      body: JSON.stringify(payload)
    }),
    env: fixture.env
  });
}

async function postReviseLive(fixture, payload) {
  const dryRes = await postRevise(fixture, { ...payload, dry_run: true });
  if (dryRes.status !== 200) return dryRes;
  const dryBody = await dryRes.json();
  if (!dryBody.preview_token) return new Response(JSON.stringify(dryBody), { status: dryRes.status, headers: { 'Content-Type': 'application/json' } });
  return postRevise(fixture, { ...payload, preview_token: dryBody.preview_token });
}

function guardNoFetch() {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${String(init.method || 'GET').toUpperCase()} ${String(url)}`);
    throw new Error(`Unexpected eBay fetch during validation/rejection path: ${String(url)}`);
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

function putsOf(stub) {
  return stub.calls.filter(c => c.method === 'PUT');
}

function publishCallsOf(stub) {
  return stub.calls.filter(c => c.url.includes('/publish'));
}

describe('POST /api/ebay/revise-item', () => {
  describe('pre-flight validation and preconditions (zero eBay calls)', () => {
    test('rejects missing item_id with 400 and no eBay calls', async () => {
      const fixture = await buildFixture();
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { title: 'New Title' });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.error, 'item_id is required');
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects unknown item id with 404 and no eBay calls', async () => {
      const fixture = await buildFixture();
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: 'item-does-not-exist', title: 'New Title' });
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.error, 'Item not found');
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects non-prefixed item id with 404 and no eBay calls', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db, { id: 'bad-id-format' });
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: 'bad-id-format', title: 'New Title' });
        assert.equal(res.status, 404);
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects items not in Listed status with 409 ITEM_NOT_LISTED and no eBay calls', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db, { status: 'Available' });
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title' });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'ITEM_NOT_LISTED');
        assert.match(body.error, /Available/);
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects items missing eBay link fields with 409 EBAY_LINK_FIELDS_MISSING and no eBay calls', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db, { offerId: null });
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title' });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_LINK_FIELDS_MISSING');
        assert.deepEqual(body.missing_fields, ['ebay_offer_id']);
        assert.match(body.error, /ebay_offer_id/);
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('reports every missing eBay link field in missing_fields', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db, { listingId: null, inventorySku: null, offerId: '  ' });
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title' });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_LINK_FIELDS_MISSING');
        assert.deepEqual(body.missing_fields, ['ebay_listing_id', 'ebay_inventory_sku', 'ebay_offer_id']);
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects description combined with description_replace', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, {
          item_id: ITEM_ID,
          description: '<p>Full replacement</p>',
          description_replace: [{ find: 'CU30128', replace: 'CU30129' }]
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error, /description_replace/);
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects malformed description_replace shapes', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const guard = guardNoFetch();
      try {
        const cases = [
          { payload: { description_replace: 'CU30128' }, pattern: /description_replace must be an array/ },
          { payload: { description_replace: [{ find: '', replace: 'X' }] }, pattern: /description_replace\[0\]/ },
          { payload: { description_replace: [{ find: 'CU30128', replace: 5 }] }, pattern: /description_replace\[0\]/ }
        ];
        for (const { payload, pattern } of cases) {
          const res = await postRevise(fixture, { item_id: ITEM_ID, ...payload });
          assert.equal(res.status, 400, JSON.stringify(payload));
          const body = await res.json();
          assert.match(body.error, pattern);
        }
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('rejects malformed aspects, invalid title, and empty revision payloads', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const guard = guardNoFetch();
      try {
        const badAspectCases = [
          { aspects: [] },
          { aspects: { Brand: [] } },
          { aspects: { '': ['x'] } }
        ];
        for (const payload of badAspectCases) {
          const res = await postRevise(fixture, { item_id: ITEM_ID, ...payload });
          assert.equal(res.status, 400, JSON.stringify(payload));
        }

        for (const title of ['', '   ', 'x'.repeat(81)]) {
          const res = await postRevise(fixture, { item_id: ITEM_ID, title });
          assert.equal(res.status, 400);
          const body = await res.json();
          assert.match(body.error, /title/);
        }

        const empty = await postRevise(fixture, { item_id: ITEM_ID });
        assert.equal(empty.status, 400);
        const emptyBody = await empty.json();
        assert.match(emptyBody.error, /No revision fields/i);

        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('returns 403 EBAY_WRITE_SCOPE_REQUIRED when stored scopes are read-only, with no eBay calls', async () => {
      const fixture = await buildFixture(READONLY_SCOPES);
      insertItem(fixture.db);
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title' });
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_WRITE_SCOPE_REQUIRED');
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('returns 409 EBAY_OFFER_NOT_FOUND when the SKU has no matching offer (GET only)', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({ offersMissing: true });
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title', dry_run: true });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_OFFER_NOT_FOUND');
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('returns 409 EBAY_LISTING_ID_MISMATCH when the live offer points at a different listing (zero writes)', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        offer: makeLiveOffer({ listing: { listingId: '999999999999', listingStatus: 'ACTIVE' } })
      });
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'New Title', dry_run: true });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_LISTING_ID_MISMATCH');
        assert.match(body.error, /999999999999/);
        assert.match(body.error, new RegExp(LISTING_ID));
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });
  });

  describe('dry run and no-op paths (zero write calls)', () => {
    test('dry run with title equal to the live title reports no_changes and issues GET calls only', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postRevise(fixture, {
          item_id: ITEM_ID,
          title: 'Live Title Original',
          dry_run: true
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.dry_run, true);
        assert.equal(body.no_changes, true);
        assert.equal(body.d1_updated, false);
        assert.deepEqual(body.changed, []);
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
        assert.ok(stub.calls.every(c => c.method === 'GET'), 'dry run must only issue GET calls');
        const row = getItemRow(fixture.db);
        assert.equal(row.listing_status, null);
        assert.equal(row.ebay_offer_synced_at, null);
      } finally { stub.restore(); }
    });

    test('dry run description_replace self-replacement matches every occurrence but reports no change', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postRevise(fixture, {
          item_id: ITEM_ID,
          description_replace: [{ find: 'CU30128', replace: 'CU30128' }],
          dry_run: true
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.description_matches[0].matches, 4);
        assert.equal(body.changed.includes('description'), false);
        assert.equal(body.no_changes, true);
        assert.equal(putsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('dry run with a non-matching description_replace find token emits DESCRIPTION_REPLACE_NO_MATCH', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postRevise(fixture, {
          item_id: ITEM_ID,
          title: 'Dry Run Title 2026',
          description_replace: [{ find: 'NO-SUCH-TOKEN', replace: 'X' }],
          dry_run: true
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.dry_run, true);
        assert.equal(body.no_changes, false);
        assert.deepEqual(body.changed, ['title']);
        assert.deepEqual(body.description_matches[0], { find: 'NO-SUCH-TOKEN', replace: 'X', matches: 0 });
        assert.ok(body.warnings.some(w => w.code === 'DESCRIPTION_REPLACE_NO_MATCH'));
        assert.match(body.message, /Push to eBay/);
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });
  });

  describe('live revision (title, description, aspects)', () => {
    test('live call without preview_token returns 400 PREVIEW_TOKEN_MISSING and makes zero eBay calls', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const guard = guardNoFetch();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, title: 'No Token Title' });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.code, 'PREVIEW_TOKEN_MISSING');
        assert.equal(guard.calls.length, 0);
      } finally { guard.restore(); }
    });

    test('title revision writes only the inventory item, keeps shipping/photos/aspects intact, and syncs D1', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      insertActiveListing(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'New Revised Title 2026' });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.dry_run, false);
        assert.equal(body.no_changes, false);
        assert.equal(body.d1_updated, true);
        assert.deepEqual(body.changed, ['title']);
        assert.deepEqual(body.diff.title, { from: 'Live Title Original', to: 'New Revised Title 2026' });

        const puts = putsOf(stub);
        assert.equal(puts.length, 1);
        assert.ok(puts[0].url.includes('/sell/inventory/v1/inventory_item/'));
        const putBody = puts[0].body;
        assert.equal(putBody.product.title, 'New Revised Title 2026');
        assert.equal(putBody.condition, 'NEW');
        assert.deepEqual(putBody.availability, { shipToLocationAvailability: { quantity: 1 } });
        assert.deepEqual(putBody.product.imageUrls, ['https://i.ebayimg.com/images/g/a.jpg']);
        assert.deepEqual(Object.keys(putBody.product.aspects).sort(),
          ['Brand', 'Certification Number', 'Player/Athlete', 'Type']);
        assert.equal('sku' in putBody, false);
        assert.equal(stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/offer/')).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);

        assert.equal(body.ebay.inventory_item.product.title, 'New Revised Title 2026');
        assert.equal(body.ebay.offer.offerId, OFFER_ID);
        assert.equal(body.ebay.snapshot_error, null);
        assert.equal(body.ebay.snapshot.success, true);
        assert.equal(body.ebay.snapshot.title, 'New Revised Title 2026');

        const row = getItemRow(fixture.db);
        assert.equal(row.listing_status, 'Active');
        assert.ok(row.ebay_offer_synced_at);
        assert.equal(row.attributes, JSON.stringify({ order_id: 'ORD-555', source: 'vinescout' }));
        const cached = fixture.db._raw.prepare(
          'SELECT title FROM ebay_active_listings WHERE ebay_listing_id = ? AND user_id = ?'
        ).get(LISTING_ID, USER_ID);
        assert.equal(cached.title, 'New Revised Title 2026');
      } finally { stub.restore(); }
    });

    test('description revision writes the inventory item and updates the offer with read-only fields stripped', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      const newDescription = '<p>Brand new description 2026</p>';
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, description: newDescription });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.changed, ['description']);
        assert.equal(body.diff.description.from_length, LIVE_DESCRIPTION.length);
        assert.equal(body.diff.description.to_length, newDescription.length);
        assert.equal(body.diff.description.changed, true);

        const puts = putsOf(stub);
        assert.equal(puts.length, 2);
        const inventoryPut = puts.find(c => c.url.includes('/inventory_item/'));
        const offerPut = puts.find(c => c.url.includes('/offer/'));
        assert.equal(inventoryPut.body.product.description, newDescription);
        assert.equal(inventoryPut.body.product.title, 'Live Title Original');

        assert.ok(offerPut.url.includes(`/sell/inventory/v1/offer/${OFFER_ID}`));
        assert.equal(offerPut.body.listingDescription, newDescription);
        for (const key of ['offerId', 'sku', 'marketplaceId', 'format', 'status', 'listing']) {
          assert.equal(key in offerPut.body, false, `offer payload must not contain ${key}`);
        }
        assert.deepEqual(offerPut.body.pricingSummary, { price: { value: '225.0', currency: 'USD' } });
        assert.equal(offerPut.body.availableQuantity, 1);
        assert.equal(offerPut.body.categoryId, '261328');
        assert.deepEqual(offerPut.body.listingPolicies, {
          fulfillmentPolicyId: 'fp-1',
          paymentPolicyId: 'pp-1',
          returnPolicyId: 'rp-1'
        });
        assert.equal(publishCallsOf(stub).length, 0);

        const row = getItemRow(fixture.db);
        assert.equal(row.listing_status, 'Active');
        assert.equal(body.ebay.offer.listingDescription, newDescription);
      } finally { stub.restore(); }
    });

    test('aspects revision merges onto live aspects, never touches the offer, and stores ebay_aspects in D1', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      const expectedAspects = {
        'Brand': ['Panini'],
        'Type': ['Sports Trading Card'],
        'Player/Athlete': ['Ronald Acuna Jr.'],
        'Certification Number': ['CU30128'],
        'Grade': ['10']
      };
      try {
        const res = await postReviseLive(fixture, {
          item_id: ITEM_ID,
          aspects: { 'Certification Number': 'CU30128', 'Grade': ['10', '10'] }
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.changed, ['aspects']);
        assert.deepEqual(body.diff.aspects.added, ['Grade']);
        assert.deepEqual(body.diff.aspects.updated, ['Certification Number']);
        assert.equal(body.diff.aspects.unchanged_names, 3);
        assert.deepEqual(body.aspects_merged, expectedAspects);

        const puts = putsOf(stub);
        assert.equal(puts.length, 1);
        assert.deepEqual(puts[0].body.product.aspects, expectedAspects);
        assert.equal(publishCallsOf(stub).length, 0);
        assert.equal(body.ebay.inventory_item.product.aspects.Grade[0], '10');

        const storedAttrs = JSON.parse(getItemRow(fixture.db).attributes);
        assert.equal(storedAttrs.order_id, 'ORD-555');
        assert.equal(storedAttrs.source, 'vinescout');
        assert.deepEqual(storedAttrs.ebay_aspects, expectedAspects);
      } finally { stub.restore(); }
    });

    test('description_replace applies literal replacements live to both the inventory item and the offer', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postReviseLive(fixture, {
          item_id: ITEM_ID,
          description_replace: [{ find: 'CU30128', replace: 'CU30129' }]
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.changed, ['description']);
        assert.equal(body.description_matches[0].matches, 4);
        const expected = LIVE_DESCRIPTION.split('CU30128').join('CU30129');
        assert.equal(body.ebay.inventory_item.product.description, expected);
        assert.equal(body.ebay.offer.listingDescription, expected);
        assert.equal(putsOf(stub).length, 2);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('description over 4000 chars omits the inventory description copy and still updates the offer', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      const longDescription = `<p>${'X'.repeat(4100)}</p>`;
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, description: longDescription });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.changed, ['description']);
        assert.equal(body.diff.description.inventory_description_skipped, true);
        assert.equal(body.diff.description.to_length, longDescription.length);
        const puts = putsOf(stub);
        assert.equal(puts.length, 2);
        const inventoryPut = puts.find(c => c.url.includes('/inventory_item/'));
        const offerPut = puts.find(c => c.url.includes('/offer/'));
        assert.equal('description' in inventoryPut.body.product, false);
        assert.equal(inventoryPut.body.product.title, 'Live Title Original');
        assert.equal(offerPut.body.listingDescription, longDescription);
        assert.equal(body.ebay.offer.listingDescription, longDescription);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('description_replace that empties the description is rejected before any write', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postReviseLive(fixture, {
          item_id: ITEM_ID,
          description_replace: [{ find: LIVE_DESCRIPTION, replace: '' }]
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error, /description must be at least 1 character/);
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('zero live package weight is omitted from the inventory payload without blocking the aspect write', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        inventory: {
          ...makeLiveInventory(),
          packageWeightAndSize: { weight: { value: 0, unit: 'POUND' }, shippingIrregular: false }
        }
      });
      try {
        const res = await postReviseLive(fixture, {
          item_id: ITEM_ID,
          aspects: { 'Certification Number': ['NEW-CERT'] }
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.diff.inventory_weight_dropped, true);
        const puts = putsOf(stub);
        assert.equal(puts.length, 1);
        const inventoryPut = puts[0];
        assert.equal('weight' in inventoryPut.body.packageWeightAndSize, false);
        assert.equal(inventoryPut.body.packageWeightAndSize.shippingIrregular, false);
        assert.deepEqual(inventoryPut.body.product.aspects['Certification Number'], ['NEW-CERT']);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('a valid live package weight is preserved in the inventory payload', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        inventory: {
          ...makeLiveInventory(),
          packageWeightAndSize: { weight: { value: 1.5, unit: 'POUND' }, shippingIrregular: false }
        }
      });
      try {
        const res = await postReviseLive(fixture, {
          item_id: ITEM_ID,
          aspects: { 'Certification Number': ['NEW-CERT'] }
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.diff.inventory_weight_dropped, false);
        const puts = putsOf(stub);
        assert.equal(puts.length, 1);
        assert.equal(puts[0].body.packageWeightAndSize.weight.value, 1.5);
      } finally { stub.restore(); }
    });

    test('repeating the same title revision is a no-op with zero additional writes', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const first = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Idempotent Title 2026' });
        assert.equal(first.status, 200);
        assert.deepEqual((await first.json()).changed, ['title']);
        assert.equal(putsOf(stub).length, 1);

        const second = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Idempotent Title 2026' });
        assert.equal(second.status, 200);
        const secondBody = await second.json();
        assert.equal(secondBody.no_changes, true);
        assert.deepEqual(secondBody.changed, []);
        assert.equal(secondBody.d1_updated, false);
        assert.equal(putsOf(stub).length, 1);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('condition-only dry_run returns 200 with condition surfaced as a revisable diff', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postRevise(fixture, { item_id: ITEM_ID, condition: 'Used', dry_run: true });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.dry_run, true);
        assert.equal(putsOf(stub).length, 0);
        assert.ok(body.changed.includes('condition'), 'condition must be surfaced as a changed field');
        assert.equal(body.diff.condition.changed, true);
        assert.equal(body.diff.condition.to, 'Used');
      } finally { stub.restore(); }
    });

    test('a title-only push never surfaces the condition field as a diff', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Condition Untouched Title' });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.ok(!body.changed.includes('condition'), 'condition must not be surfaced for a title-only push');
        assert.equal(body.diff.condition.changed, false);
        assert.equal(putsOf(stub)[0].body.condition, 'NEW');
      } finally { stub.restore(); }
    });

  });

  describe('eBay failure handling', () => {
    test('eBay 400 on the inventory write returns EBAY_API_ERROR with ebay_errors and leaves D1 untouched', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        inventoryPut: () => jsonResponse({
          errors: [{ errorId: 25002, message: 'Invalid', longMessage: 'The item is invalid: aspects' }]
        }, 400)
      });
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Rejected Title' });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.code, 'EBAY_API_ERROR');
        assert.equal(body.error, 'The item is invalid: aspects');
        assert.equal(body.ebay_http_status, 400);
        assert.equal(body.ebay_errors[0].errorId, 25002);
        assert.equal(stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/offer/')).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);

        const row = getItemRow(fixture.db);
        assert.equal(row.listing_status, null);
        assert.equal(row.ebay_offer_synced_at, null);
        assert.equal(row.attributes, JSON.stringify({ order_id: 'ORD-555', source: 'vinescout' }));
      } finally { stub.restore(); }
    });

    test('eBay 429 after retries returns 429 and never calls updateOffer or publish', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        inventoryPut: () => jsonResponse({
          errors: [{ errorId: 25001, message: 'Rate limit exceeded' }]
        }, 429)
      });
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, description: '<p>Too fast</p>' });
        assert.equal(res.status, 429);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_API_ERROR');
        assert.equal(body.ebay_http_status, 429);
        assert.match(body.error, /Rate limit exceeded/);
        assert.equal(putsOf(stub).length, 3);
        assert.equal(stub.calls.filter(c => c.url.includes('/offer/') && c.method === 'PUT').length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('eBay timeout returns 504 with isTimeout mapping and zero D1 writes', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        inventoryPut: () => { throw Object.assign(new Error('Request timeout'), { name: 'TimeoutError' }); }
      });
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Slow Title' });
        assert.equal(res.status, 504);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_API_ERROR');
        assert.equal(body.ebay_http_status, 504);
        assert.match(body.error, /timed out/);
        assert.equal(getItemRow(fixture.db).ebay_offer_synced_at, null);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('a Browse snapshot failure is reported in snapshot_error while the revision still succeeds', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({
        browse: () => jsonResponse({ errors: [{ errorId: 10001, message: 'Internal error' }] }, 500)
      });
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Snapshot Fails Title' });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.deepEqual(body.changed, ['title']);
        assert.equal(body.ebay.snapshot, null);
        assert.match(body.ebay.snapshot_error, /Failed to fetch eBay listing snapshot/);
        const row = getItemRow(fixture.db);
        assert.equal(row.listing_status, 'Active');
        assert.equal(body.d1_updated, true);
      } finally { stub.restore(); }
    });

    test('missing live inventory item returns 409 EBAY_INVENTORY_ITEM_NOT_FOUND with zero writes', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest({ inventoryNotFound: true });
      try {
        const res = await postReviseLive(fixture, { item_id: ITEM_ID, title: 'Orphan Title' });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_INVENTORY_ITEM_NOT_FOUND');
        assert.equal(putsOf(stub).length, 0);
        assert.equal(publishCallsOf(stub).length, 0);
      } finally { stub.restore(); }
    });

    test('condition-only dry_run returns 200 with preview_token and correlation_id', async () => {
      const fixture = await buildFixture();
      insertItem(fixture.db);
      const stub = stubEbayRest();
      try {
        const res = await reviseItemPost({
          request: new Request('https://outpost.techtrekgt.test/api/ebay/revise-item', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: fixture.cookie
            },
            body: JSON.stringify({
              item_id: ITEM_ID,
              condition: 'USED_GOOD',
              dry_run: true
            })
          }),
          env: fixture.env
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.dry_run, true);
        assert.ok(body.preview_token);
        assert.ok(typeof body.correlation_id === 'string' && body.correlation_id.length > 0);
        assert.ok(body.changed.includes('condition'));
        assert.equal(putsOf(stub).length, 0);
      } finally { stub.restore(); }
    });
  });
});



