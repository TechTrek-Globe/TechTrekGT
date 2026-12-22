import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createEbayListing,
  reviseEbayListing,
  resolveInventoryConditionEnum,
  EBAY_INVENTORY_LOCATION_KEY
} from '../functions/api/ebay/tokenHelper.js';
import { onRequestPost as ebayCreateListingHandler } from '../functions/api/ebay/create-listing.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_ENC_KEY = 'test-encryption-key-32-bytes-minimum-length!';
const USER_ID = 'usr-ebay-list-test';
const ITEM_ID = 'item-ebay-list-1';
const SKU = 'TT-NFL-001';
const OFFER_ID = 'OFFER-P2C-1';
const LISTING_ID = '160987654321';
const ITEM_IMAGE = 'https://i.ebayimg.com/images/g/test/s-l1600.jpg';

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
        first() {
          const stmt = db.prepare(sql);
          return stmt.get(...boundParams) || null;
        },
        all() {
          const stmt = db.prepare(sql);
          return { results: stmt.all(...boundParams) };
        },
        run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return {
            success: true,
            meta: { changes: info.changes, last_row_id: info.lastInsertRowid }
          };
        }
      };
    },
    async batch(statements) {
      return statements.map(s => s.run());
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

/**
 * Fetch stub for the Sell Inventory / Account / Taxonomy REST sequence used by createEbayListing.
 * Records every call as { method, url, body } and never performs a real network request.
 */
function stubEbayInventoryFetch(options = {}) {
  const opts = {
    locationExists: true,
    policiesAvailable: true,
    createOfferId: OFFER_ID,
    publishListingId: LISTING_ID,
    offersBySku: {},
    inventoryItems: {},
    extra: null,
    ...options
  };
  const calls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url: u, body });

    if (typeof opts.extra === 'function') {
      const custom = await opts.extra({ method, url: u, body, calls });
      if (custom) return custom;
    }

    if (u.includes('/sell/account/v1/fulfillment_policy')) {
      if (!opts.policiesAvailable) {
        return jsonResponse({ errors: [{ errorId: 20403, message: 'Seller is not opted in to Business Policies' }] }, 400);
      }
      return jsonResponse({
        fulfillmentPolicies: [
          {
            fulfillmentPolicyId: 'FP_FREE',
            name: 'Free Shipping',
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }],
            shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ freeShipping: true, shippingCost: { value: '0.00' } }] }]
          },
          {
            fulfillmentPolicyId: 'FP_FLAT_995',
            name: 'Flat Rate $9.95',
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: false }],
            shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ freeShipping: false, shippingCost: { value: '9.95' } }] }]
          }
        ]
      });
    }
    if (u.includes('/sell/account/v1/return_policy')) {
      if (!opts.policiesAvailable) return jsonResponse({ errors: [{ errorId: 20403 }] }, 400);
      return jsonResponse({
        returnPolicies: [
          { returnPolicyId: 'RP_30', name: '30 Day Returns', categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }] }
        ]
      });
    }
    if (u.includes('/sell/account/v1/payment_policy')) {
      if (!opts.policiesAvailable) return jsonResponse({ errors: [{ errorId: 20403 }] }, 400);
      return jsonResponse({
        paymentPolicies: [
          { paymentPolicyId: 'PP_MP', name: 'eBay Managed Payments', immediatePay: true, categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }] }
        ]
      });
    }
    if (u.includes('/commerce/taxonomy/v1/category_tree/0/get_category_suggestions')) {
      return jsonResponse({
        categorySuggestions: [{ category: { categoryId: '261328', categoryName: 'Trading Card Singles' } }]
      });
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
      return jsonResponse({ responses: [] });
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
    if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
      return jsonResponse({});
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
    throw new Error(`Unhandled fetch in test stub: ${method} ${u}`);
  };

  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

describe('1-Click eBay Listing Creation Engine (Sell Inventory API)', () => {
  let mockDb;
  let mockEnv;
  let authToken;

  beforeEach(async () => {
    mockDb = createMockD1();

    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, token_version)
      VALUES (?, ?, 'hash', 'Seller', 1)
    `).run(USER_ID, 'seller@techtrek.test');

    const encryptedAccess = await encryptToken('ebay-access-token-12345', TEST_ENC_KEY);
    const encryptedRefresh = await encryptToken('ebay-refresh-token-67890', TEST_ENC_KEY);
    const futureExp = new Date(Date.now() + 7200 * 1000).toISOString();
    const farFutureExp = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

    mockDb._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (
        id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes
      ) VALUES ('tok-1', ?, ?, ?, ?, ?, 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory')
    `).run(USER_ID, encryptedAccess, encryptedRefresh, futureExp, farFutureExp);

    mockDb._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref)
      VALUES ('inv-1', ?, 'INV-TEST-001')
    `).run(USER_ID);

    mockDb._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, category, unit_price,
        current_list_price, min_sell_price, buyer_shipping_cost, status,
        sport_genre, athlete_person, authenticator, cert_number,
        notes, image_url, attributes
      ) VALUES (
        ?, ?, 'inv-1', ?, ?, ?, ?,
        ?, ?, ?, 'Available',
        ?, ?, ?, ?,
        ?, ?, ?
      )
    `).run(
      ITEM_ID,
      USER_ID,
      '2023 Panini Prizm CJ Stroud Rookie Card Silver Prizm #339 Houston Texans',
      SKU,
      'Sports Cards',
      25.00,
      149.99,
      40.00,
      4.95,
      'Football',
      'C.J. Stroud',
      'PSA',
      '91827364',
      'Clean corners and edges. Stored in magnetic one-touch case.',
      ITEM_IMAGE,
      JSON.stringify({ condition: 'Brand New / Mint', card_grade: 'PSA 10', parallel: 'Silver Prizm', brand: 'Panini' })
    );

    mockEnv = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
      EBAY_ENV: 'sandbox'
    };

    authToken = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
  });

  describe('createEbayListing Inventory REST sequence', () => {
    it('creates inventory item, offer, and publishes through Sell Inventory REST', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const result = await createEbayListing(mockEnv, 'ebay-test-token', {
          title: '2023 Panini Prizm CJ Stroud Rookie Card Silver Prizm #339',
          descriptionHtml: '<div><p>Authentic Rookie Card</p></div>',
          price: 149.99,
          sku: SKU,
          condition: 'Brand New',
          category: 'Sports Cards',
          imageUrl: ITEM_IMAGE,
          brand: 'Panini',
          athlete: 'C.J. Stroud',
          sport: 'Football',
          authenticator: 'PSA',
          certNumber: '91827364',
          buyerShippingCost: 9.95,
          isFreeShipping: false
        });

        assert.equal(result.success, true);
        assert.equal(result.action, 'created');
        assert.equal(result.listing_id, LISTING_ID);
        assert.equal(result.ebay_url, `https://www.ebay.com/itm/${LISTING_ID}`);
        assert.equal(result.price, '149.99');
        assert.equal(result.ack, 'Success');
        assert.equal(result.offer_id, OFFER_ID);
        assert.equal(result.inventory_sku, SKU);

        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes(`/sell/inventory/v1/inventory_item/${SKU}`));
        assert.ok(itemPut, 'Must PUT the inventory item by SKU');
        assert.equal(itemPut.body.condition, 'NEW', 'Brand New maps to Inventory condition NEW');
        assert.equal(itemPut.body.availability.shipToLocationAvailability.quantity, 1);
        assert.equal(itemPut.body.product.title, '2023 Panini Prizm CJ Stroud Rookie Card Silver Prizm #339');
        assert.deepEqual(itemPut.body.product.imageUrls, [ITEM_IMAGE]);
        assert.deepEqual(itemPut.body.product.aspects.Brand, ['Panini']);
        assert.deepEqual(itemPut.body.product.aspects['Player/Athlete'], ['C.J. Stroud']);
        assert.deepEqual(itemPut.body.product.aspects['Professional Grader'], ['PSA']);

        const offerPost = stub.calls.find(c => c.method === 'POST' && c.url.endsWith('/sell/inventory/v1/offer'));
        assert.ok(offerPost, 'Must POST the offer');
        assert.equal(offerPost.body.sku, SKU);
        assert.equal(offerPost.body.marketplaceId, 'EBAY_US');
        assert.equal(offerPost.body.format, 'FIXED_PRICE');
        assert.equal(offerPost.body.categoryId, '261328', 'Taxonomy leaf suggestion is used when no categoryId is provided');
        assert.equal(offerPost.body.merchantLocationKey, EBAY_INVENTORY_LOCATION_KEY);
        assert.equal(offerPost.body.listingPolicies.fulfillmentShippingPolicyId, 'FP_FLAT_995');
        assert.equal(offerPost.body.listingPolicies.returnPolicyId, 'RP_30');
        assert.equal(offerPost.body.listingPolicies.fulfillmentPaymentPolicyId, 'PP_MP');
        assert.deepEqual(offerPost.body.pricingSummary.price, { currency: 'USD', value: '149.99' });

        const publishCall = stub.calls.find(c => c.method === 'POST' && c.url.endsWith(`/offer/${OFFER_ID}/publish`));
        assert.ok(publishCall, 'Must publish the created offer');

        const tradingCalls = stub.calls.filter(c => c.url.includes('ws/api.dll'));
        assert.equal(tradingCalls.length, 0, 'No Trading API XML call may run for the Inventory create path');
      } finally {
        stub.restore();
      }
    });

    it('serializes Graded (2750) conditionDescriptors into the inventory item PUT payload', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const result = await createEbayListing(mockEnv, 'ebay-test-token', {
          title: '2023 Panini Prizm CJ Stroud Rookie Card PSA 10',
          descriptionHtml: '<div><p>Graded card</p></div>',
          price: 149.99,
          sku: SKU,
          conditionId: '2750',
          conditionEnum: 'LIKE_NEW',
          category: 'Sports Cards',
          categoryId: '261328',
          imageUrl: ITEM_IMAGE,
          conditionDescriptors: {
            condition_id: '2750',
            values: { '10002': '50011', '10001': '50001' },
            additional_info: { '10003': '91827364' }
          }
        });
        assert.equal(result.success, true);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes(`/sell/inventory/v1/inventory_item/${SKU}`));
        assert.ok(itemPut, 'Must PUT the inventory item by SKU');
        assert.equal(itemPut.body.condition, 'LIKE_NEW');
        assert.deepEqual(itemPut.body.conditionDescriptors, [
          { name: '10001', values: ['50001'] },
          { name: '10002', values: ['50011'] },
          { name: '10003', additionalInfo: '91827364' }
        ]);
      } finally {
        stub.restore();
      }
    });

    it('serializes Ungraded (4000) Card Condition descriptors and omits the field when none are supplied', async () => {
      const gradedStub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const result = await createEbayListing(mockEnv, 'ebay-test-token', {
          title: '2023 Panini Prizm CJ Stroud Rookie Card',
          descriptionHtml: '<div><p>Raw card</p></div>',
          price: 49.99,
          sku: SKU,
          conditionId: '4000',
          conditionEnum: 'USED_VERY_GOOD',
          category: 'Sports Cards',
          categoryId: '261328',
          imageUrl: ITEM_IMAGE,
          conditionDescriptors: { condition_id: '4000', values: { '40001': '400011' } }
        });
        assert.equal(result.success, true);
        const put = gradedStub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.deepEqual(put.body.conditionDescriptors, [{ name: '40001', values: ['400011'] }]);
      } finally {
        gradedStub.restore();
      }

      const plainStub = stubEbayInventoryFetch({ locationExists: true });
      try {
        await createEbayListing(mockEnv, 'ebay-test-token', {
          title: '2023 Panini Prizm CJ Stroud Rookie Card',
          descriptionHtml: '<div><p>Plain item</p></div>',
          price: 49.99,
          sku: SKU,
          condition: 'Brand New',
          category: 'Sports Cards',
          categoryId: '261328',
          imageUrl: ITEM_IMAGE
        });
        const put = plainStub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.equal('conditionDescriptors' in put.body, false, 'conditionDescriptors must be omitted when empty');
      } finally {
        plainStub.restore();
      }
    });

    it('enforces title length <= 80 characters with word boundary cut', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        const longTitle = '2023 Panini Prizm Football Blaster Box Factory Sealed Unopened Rookie Variation Auto Relic Card Pack';
        assert.ok(longTitle.length > 80);

        await createEbayListing(mockEnv, 'ebay-test-token', {
          title: longTitle,
          price: 49.95,
          sku: SKU,
          condition: 'New',
          categoryId: '261328',
          imageUrl: ITEM_IMAGE
        });

        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.ok(itemPut);
        assert.ok(itemPut.body.product.title.length <= 80, `Title must be <= 80 chars (got ${itemPut.body.product.title.length})`);
      } finally {
        stub.restore();
      }
    });

    it('rejects listings without a real image URL and never calls eBay', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        await assert.rejects(
          async () => createEbayListing(mockEnv, 'ebay-test-token', {
            title: 'Unphotographed Collectible Plate',
            price: 29.99,
            sku: SKU
          }),
          (err) => {
            assert.match(err.message, /item photo is required/i);
            assert.equal(err.statusCode, 400);
            assert.equal(err.code, 'EBAY_IMAGES_REQUIRED');
            return true;
          }
        );
        assert.equal(stub.calls.length, 0, 'Missing image must fail before any eBay call');
      } finally {
        stub.restore();
      }
    });

    it('fails fast with an actionable Business Policies error when seller is not opted in', async () => {
      const stub = stubEbayInventoryFetch({ policiesAvailable: false });
      try {
        await assert.rejects(
          async () => createEbayListing(mockEnv, 'ebay-test-token', {
            title: 'Business Policy Missing Test Item',
            price: 19.99,
            sku: SKU,
            categoryId: '261328',
            imageUrl: ITEM_IMAGE
          }),
          (err) => {
            assert.match(err.message, /Business Policies/i);
            assert.match(err.message, /Seller Hub/i);
            assert.equal(err.code, 'EBAY_BUSINESS_POLICIES_REQUIRED');
            return true;
          }
        );
        const inventoryCalls = stub.calls.filter(c => c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.equal(inventoryCalls.length, 0, 'Must not write inventory items when policies are missing');
      } finally {
        stub.restore();
      }
    });

    it('throws buildEbayRestError details when publishOffer fails', async () => {
      const stub = stubEbayInventoryFetch({
        extra: ({ method, url }) => {
          if (method === 'POST' && url.endsWith('/publish')) {
            return jsonResponse({ errors: [{ errorId: 25002, message: 'The category selected is not valid for listing fixed price items.' }] }, 400);
          }
          return null;
        }
      });
      try {
        await assert.rejects(
          async () => createEbayListing(mockEnv, 'ebay-test-token', {
            title: 'Test Item',
            price: 19.99,
            sku: SKU,
            categoryId: '261328',
            imageUrl: ITEM_IMAGE
          }),
          /The category selected is not valid for listing fixed price items/
        );
      } finally {
        stub.restore();
      }
    });

    it('maps condition text to Inventory condition enums', () => {
      assert.equal(resolveInventoryConditionEnum(null, 'Brand New'), 'NEW');
      assert.equal(resolveInventoryConditionEnum(null, 'Like New'), 'LIKE_NEW');
      assert.equal(resolveInventoryConditionEnum(null, 'Used'), 'USED_GOOD');
      assert.equal(resolveInventoryConditionEnum(null, 'Very Good'), 'USED_VERY_GOOD');
      assert.equal(resolveInventoryConditionEnum(null, 'For parts'), 'FOR_PARTS_OR_NOT_WORKING');
      assert.equal(resolveInventoryConditionEnum(null, 'Excellent'), 'USED_EXCELLENT');
      assert.equal(resolveInventoryConditionEnum(null, 'Flawed / As-Is'), 'FOR_PARTS_OR_NOT_WORKING');
      assert.equal(resolveInventoryConditionEnum(null, 'Mint'), 'LIKE_NEW');
      assert.equal(resolveInventoryConditionEnum(null, 'Near Mint'), 'LIKE_NEW');
      assert.equal(resolveInventoryConditionEnum(null, 'Authentic Used / Game-Used'), 'USED_GOOD');
      assert.equal(resolveInventoryConditionEnum(null, 'New / Unopened'), 'NEW');
      assert.equal(resolveInventoryConditionEnum(null, 'Good'), 'USED_GOOD');
    });

    it('writes conditionDescription on create and truncates it to 1000 characters', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        await createEbayListing(mockEnv, 'ebay-test-token', {
          title: '2023 Panini Prizm CJ Stroud Rookie Card Silver Prizm #339',
          price: 149.99,
          sku: SKU,
          categoryId: '261328',
          imageUrl: ITEM_IMAGE,
          condition: 'Excellent',
          conditionDescription: 'Minor corner wear'
        });
        const firstPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.ok(firstPut, 'Must PUT the inventory item');
        assert.equal(firstPut.body.condition, 'USED_EXCELLENT');
        assert.equal(firstPut.body.conditionDescription, 'Minor corner wear');

        const longDescription = 'A'.repeat(1200);
        await createEbayListing(mockEnv, 'ebay-test-token', {
          title: 'Second listing title',
          price: 99.99,
          sku: `${SKU}-2`,
          categoryId: '261328',
          imageUrl: ITEM_IMAGE,
          condition: 'Very Good',
          conditionDescription: longDescription
        });
        const itemPuts = stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        const secondPut = itemPuts[itemPuts.length - 1];
        assert.equal(secondPut.body.conditionDescription.length, 1000);
      } finally {
        stub.restore();
      }
    });

    it('rejects a condition enum outside conditionPolicyEnums before any inventory PUT', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        await assert.rejects(
          () => createEbayListing(mockEnv, 'ebay-test-token', {
            title: '2023 Panini Prizm CJ Stroud Rookie Card Silver Prizm #339',
            price: 149.99,
            sku: SKU,
            categoryId: '261328',
            imageUrl: ITEM_IMAGE,
            condition: 'Used',
            conditionPolicyEnums: ['LIKE_NEW']
          }),
          (err) => {
            assert.equal(err.statusCode, 400);
            assert.equal(err.code, 'EBAY_CONDITION_NOT_ALLOWED');
            assert.match(err.message, /USED_GOOD/);
            assert.match(err.message, /261328/);
            return true;
          }
        );
        assert.equal(stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/')).length, 0);
      } finally {
        stub.restore();
      }
    });
  });

  describe('POST /api/ebay/create-listing Endpoint Integration', () => {
    function postCreate(body) {
      return new Request('http://localhost:3001/api/ebay/create-listing', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cookie': `auth_token=${authToken}`
        },
        body: JSON.stringify(body)
      });
    }

    it('rejects unauthenticated requests with 401', async () => {
      const req = new Request('http://localhost:3001/api/ebay/create-listing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_id: ITEM_ID })
      });
      const res = await ebayCreateListingHandler({ request: req, env: mockEnv });
      assert.equal(res.status, 401);
    });

    it('rejects requests missing item_id with 400', async () => {
      const res = await ebayCreateListingHandler({ request: postCreate({}), env: mockEnv });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error, 'item_id is required');
    });

    it('returns 404 if item does not exist in inventory', async () => {
      const res = await ebayCreateListingHandler({ request: postCreate({ item_id: 'non-existent-id' }), env: mockEnv });
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.error, 'Item not found in inventory');
    });

    it('passes modal condition fields through to the inventory payload', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const res = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            condition: 'Flawed / As-Is',
            condition_id: '7000',
            condition_enum: 'FOR_PARTS_OR_NOT_WORKING',
            condition_description: 'Cracked display case',
            condition_policy_allowed: ['FOR_PARTS_OR_NOT_WORKING', 'USED_GOOD']
          }),
          env: mockEnv
        });
        assert.equal(res.status, 200);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.ok(itemPut, 'Must PUT the inventory item');
        assert.equal(itemPut.body.condition, 'FOR_PARTS_OR_NOT_WORKING');
        assert.equal(itemPut.body.conditionDescription, 'Cracked display case');
      } finally {
        stub.restore();
      }
    });

    it('forwards body condition_descriptors and blocks missing required descriptors with 400', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const blocked = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            condition: 'Graded',
            condition_id: '2750',
            condition_enum: 'LIKE_NEW',
            condition_descriptors: { condition_id: '2750', values: { '10001': '50001' } },
            condition_descriptor_required_ids: ['10001', '10002']
          }),
          env: mockEnv
        });
        assert.equal(blocked.status, 400);
        const blockedBody = await blocked.json();
        assert.equal(blockedBody.code, 'EBAY_CONDITION_DESCRIPTORS_REQUIRED');
        assert.match(blockedBody.error, /10002/);
        assert.equal(stub.calls.length, 0, 'No eBay call may run when required descriptors are missing');

        const res = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            condition: 'Graded',
            condition_id: '2750',
            condition_enum: 'LIKE_NEW',
            condition_descriptors: {
              condition_id: '2750',
              values: { '10001': '50001', '10002': '50011' },
              additional_info: { '10003': '91827364' }
            },
            condition_descriptor_required_ids: ['10001', '10002']
          }),
          env: mockEnv
        });
        assert.equal(res.status, 200);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.ok(itemPut, 'Must PUT the inventory item');
        assert.equal(itemPut.body.condition, 'LIKE_NEW');
        assert.deepEqual(itemPut.body.conditionDescriptors, [
          { name: '10001', values: ['50001'] },
          { name: '10002', values: ['50011'] },
          { name: '10003', additionalInfo: '91827364' }
        ]);
      } finally {
        stub.restore();
      }
    });

    it('rejects malformed condition_descriptors with 400 before any eBay call', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const nonNumeric = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            condition_descriptors: { values: { grader: '50001' } }
          }),
          env: mockEnv
        });
        assert.equal(nonNumeric.status, 400);
        assert.match((await nonNumeric.json()).error, /invalid descriptor id or value/);

        const arrayPayload = await ebayCreateListingHandler({
          request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false, condition_descriptors: ['10001'] }),
          env: mockEnv
        });
        assert.equal(arrayPayload.status, 400);
        assert.match((await arrayPayload.json()).error, /condition_descriptors must be an object/);

        const tooManyValues = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            condition_descriptors: { values: { '10001': ['1', '2', '3', '4', '5', '6'] } }
          }),
          env: mockEnv
        });
        assert.equal(tooManyValues.status, 400);
        assert.equal(stub.calls.length, 0, 'Malformed descriptors must fail before any eBay call');
      } finally {
        stub.restore();
      }
    });

    it('rejects a non-numeric condition_id with 400 before any eBay call', async () => {
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const res = await ebayCreateListingHandler({
          request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false, condition_id: 'abc' }),
          env: mockEnv
        });
        assert.equal(res.status, 400);
        const data = await res.json();
        assert.match(data.error, /condition_id must be a numeric/);
        assert.equal(stub.calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/')).length, 0);
      } finally {
        stub.restore();
      }
    });

    it('falls back to persisted attributes.condition_descriptors when the body omits them', async () => {
      mockDb._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
        JSON.stringify({
          condition: 'Brand New / Mint',
          card_grade: 'PSA 10',
          condition_descriptors: { condition_id: '2750', values: { '10001': '50001', '10002': '50011' } }
        }),
        ITEM_ID
      );
      const stub = stubEbayInventoryFetch({ locationExists: true });
      try {
        const res = await ebayCreateListingHandler({
          request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false, condition_id: '2750', condition_enum: 'LIKE_NEW' }),
          env: mockEnv
        });
        assert.equal(res.status, 200);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/inventory_item/'));
        assert.ok(itemPut, 'Must PUT the inventory item');
        assert.deepEqual(itemPut.body.conditionDescriptors, [
          { name: '10001', values: ['50001'] },
          { name: '10002', values: ['50011'] }
        ]);
      } finally {
        stub.restore();
      }
    });

    it('rejects items with zero real image URLs with HTTP 400 before any eBay call', async () => {
      mockDb._raw.prepare('UPDATE auction_items SET image_url = NULL WHERE id = ?').run(ITEM_ID);
      const stub = stubEbayInventoryFetch();
      try {
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 400);
        const data = await res.json();
        assert.match(data.error, /item photo is required/i);
        assert.equal(stub.calls.length, 0, 'No eBay call may run for an item without photos');
      } finally {
        stub.restore();
      }
    });

    it('publishes through the Inventory API and persists listing, offer, and SKU columns atomically', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.success, true);
        assert.equal(data.listing_id, LISTING_ID);
        assert.equal(data.ebay_url, `https://www.ebay.com/itm/${LISTING_ID}`);
        assert.equal(data.price, '149.99');

        const updatedItem = mockDb._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(ITEM_ID);
        assert.equal(updatedItem.ebay_listing_id, LISTING_ID);
        assert.equal(updatedItem.ebay_offer_id, OFFER_ID);
        assert.equal(updatedItem.ebay_inventory_sku, SKU);
        assert.ok(updatedItem.ebay_offer_synced_at, 'ebay_offer_synced_at must be stamped');
        assert.equal(updatedItem.status, 'Listed');
        assert.equal(updatedItem.listing_status, 'Active');
        assert.equal(updatedItem.platform, 'eBay');
        assert.equal(updatedItem.current_list_price, 149.99);

        const activeListing = mockDb._raw.prepare('SELECT * FROM ebay_active_listings WHERE ebay_listing_id = ?').get(LISTING_ID);
        assert.ok(activeListing, 'Must insert ebay_active_listings record');
        assert.equal(activeListing.sku, SKU);

        const platformListing = mockDb._raw.prepare('SELECT * FROM auction_item_platform_listings WHERE item_id = ? AND platform_name = ?').get(ITEM_ID, 'eBay');
        assert.ok(platformListing);
        assert.equal(platformListing.external_listing_id, LISTING_ID);
      } finally {
        stub.restore();
      }
    });

    it('revises an existing listing through the Inventory API when an offer exists', async () => {
      const existingListingId = '110999888777';
      mockDb._raw.prepare('UPDATE auction_items SET ebay_listing_id = ? WHERE id = ?').run(existingListingId, ITEM_ID);

      const stub = stubEbayInventoryFetch({
        offersBySku: {
          [SKU]: [{ offerId: 'OFFER-EXIST', sku: SKU, listing: { listingId: existingListingId } }]
        },
        inventoryItems: {
          [SKU]: {
            sku: SKU,
            condition: 'USED_GOOD',
            product: { title: 'Old title', description: 'Old body', imageUrls: [ITEM_IMAGE], aspects: { Brand: ['Panini'] } },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          }
        }
      });
      try {
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 159.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.action, 'revised');
        assert.equal(data.listing_id, existingListingId);

        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes(`/sell/inventory/v1/inventory_item/${SKU}`));
        assert.ok(itemPut, 'Must PUT the merged inventory item');
        assert.deepEqual(itemPut.body.product.imageUrls, [ITEM_IMAGE]);
        assert.equal(Object.prototype.hasOwnProperty.call(itemPut.body, 'sku'), false, 'Inventory item payload must not include sku');

        const offerPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/offer/OFFER-EXIST'));
        assert.ok(offerPut, 'Must PUT the offer price update');
        assert.deepEqual(offerPut.body.pricingSummary.price, { currency: 'USD', value: '159.99' });

        const row = mockDb._raw.prepare('SELECT ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ?').get(ITEM_ID);
        assert.equal(row.ebay_offer_id, 'OFFER-EXIST');
        assert.equal(row.ebay_inventory_sku, SKU);
      } finally {
        stub.restore();
      }
    });

    it('republishes a fresh Inventory listing when the existing listing has ended', async () => {
      const endedListingId = '110999888777';
      mockDb._raw.prepare('UPDATE auction_items SET ebay_listing_id = ? WHERE id = ?').run(endedListingId, ITEM_ID);
      let offerPutAttempts = 0;

      const stub = stubEbayInventoryFetch({
        createOfferId: 'OFFER-NEW',
        publishListingId: '110999888999',
        offersBySku: {
          [SKU]: [{ offerId: 'OFFER-ENDED', sku: SKU, listing: { listingId: endedListingId } }]
        },
        inventoryItems: {
          [SKU]: {
            sku: SKU,
            condition: 'USED_GOOD',
            product: { title: 'Old title', description: 'Old body', imageUrls: [ITEM_IMAGE], aspects: { Brand: ['Panini'] } },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          }
        },
        extra: ({ method, url }) => {
          if (method === 'PUT' && url.includes('/sell/inventory/v1/offer/OFFER-ENDED')) {
            offerPutAttempts += 1;
            return jsonResponse({ errors: [{ errorId: 291, message: 'This listing has ended and cannot be revised.' }] }, 400);
          }
          return null;
        }
      });
      try {
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 159.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.action, 'republished');
        assert.equal(data.listing_id, '110999888999');
        assert.equal(offerPutAttempts, 1, 'Revise must be attempted before republishing');
        const offerPost = stub.calls.find(c => c.method === 'POST' && c.url.endsWith('/sell/inventory/v1/offer'));
        assert.ok(offerPost, 'Republish must create a fresh offer');
        assert.equal(offerPost.body.sku, SKU);
      } finally {
        stub.restore();
      }
    });

    it('merges persisted attributes.ebay_aspects into product.aspects and overrides heuristics', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        mockDb._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
          JSON.stringify({
            condition: 'Brand New / Mint',
            brand: 'Panini',
            ebay_aspects: { 'Player/Athlete': ['Ronald Acuna Jr.'], Team: ['Atlanta Braves'] }
          }),
          ITEM_ID
        );
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 200);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes(`/sell/inventory/v1/inventory_item/${SKU}`));
        assert.ok(itemPut, 'Must PUT the inventory item by SKU');
        assert.deepEqual(itemPut.body.product.aspects['Player/Athlete'], ['Ronald Acuna Jr.']);
        assert.deepEqual(itemPut.body.product.aspects.Team, ['Atlanta Braves']);
        assert.deepEqual(itemPut.body.product.aspects.Brand, ['Panini'], 'Non-overridden heuristics survive');
      } finally {
        stub.restore();
      }
    });

    it('accepts body.aspects over persisted ebay_aspects on a per-name basis', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        mockDb._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
          JSON.stringify({
            condition: 'Brand New / Mint',
            ebay_aspects: { 'Player/Athlete': ['Ronald Acuna Jr.'], Team: ['Atlanta Braves'] }
          }),
          ITEM_ID
        );
        const res = await ebayCreateListingHandler({
          request: postCreate({
            item_id: ITEM_ID,
            price: 149.99,
            use_ai: false,
            aspects: { Team: ['Boston Celtics'] }
          }),
          env: mockEnv
        });
        assert.equal(res.status, 200);
        const itemPut = stub.calls.find(c => c.method === 'PUT' && c.url.includes(`/sell/inventory/v1/inventory_item/${SKU}`));
        assert.deepEqual(itemPut.body.product.aspects.Team, ['Boston Celtics']);
        assert.deepEqual(itemPut.body.product.aspects['Player/Athlete'], ['Ronald Acuna Jr.']);
      } finally {
        stub.restore();
      }
    });

    it('returns 400 EBAY_ASPECTS_REQUIRED with missing names and makes no eBay call', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        mockDb._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
          JSON.stringify({ condition: 'Brand New / Mint', ebay_aspects_required: ['Season', 'Team'] }),
          ITEM_ID
        );
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_ASPECTS_REQUIRED');
        assert.deepEqual(body.missing, ['Season', 'Team']);
        assert.match(body.error, /Season, Team/);
        assert.equal(stub.calls.length, 0, 'No eBay call may run when required aspects are missing');
      } finally {
        stub.restore();
      }
    });

    it('blocks a body that omits persisted condition_descriptor_required_ids', async () => {
      const stub = stubEbayInventoryFetch();
      try {
        mockDb._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
          JSON.stringify({
            condition: 'Brand New / Mint',
            card_grade: 'PSA 10',
            condition_descriptor_required_ids: ['10001', '10002']
          }),
          ITEM_ID
        );
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_CONDITION_DESCRIPTORS_REQUIRED');
        assert.deepEqual(body.missing_descriptor_ids, ['10001', '10002']);
        assert.equal(stub.calls.length, 0, '1-Click publish must fail closed on persisted required descriptors');
      } finally {
        stub.restore();
      }
    });

    it('surfaces verbatim eBay publish errors with errorId and failing aspect name', async () => {
      const stub = stubEbayInventoryFetch({
        extra: ({ method, url }) => {
          if (method === 'POST' && url.endsWith('/publish')) {
            return jsonResponse({
              errors: [{
                errorId: 25002,
                domain: 'API_INVENTORY',
                category: 'REQUEST',
                message: 'Invalid value for aspect Team',
                longMessage: 'Invalid value for aspect Team. See the documentation.',
                parameters: [{ name: 'aspectName', value: 'Team' }]
              }]
            }, 400);
          }
          return null;
        }
      });
      try {
        const res = await ebayCreateListingHandler({ request: postCreate({ item_id: ITEM_ID, price: 149.99, use_ai: false }), env: mockEnv });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.code, 'EBAY_PUBLISH_FAILED');
        assert.equal(body.details.ebayErrors[0].errorId, 25002);
        assert.equal(body.details.ebayErrors[0].aspectName, 'Team');
        assert.match(body.error, /Invalid value for aspect Team/);
      } finally {
        stub.restore();
      }
    });
  });
});

