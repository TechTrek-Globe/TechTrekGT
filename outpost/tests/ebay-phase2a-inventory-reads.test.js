import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fetchEbayActiveSellerListings,
  fetchSingleEbayListing,
  fetchEbayItemSnapshot
} from '../functions/api/ebay/tokenHelper.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const TEST_TOKEN_ENCRYPTION_KEY = 'test-dedicated-token-encryption-key-32b';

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
    }
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function seedUser(db, userId) {
  db._raw.prepare(`
    INSERT INTO users (id, email, password_hash, name, status, email_verified, is_admin)
    VALUES (?, ?, 'phase2a-hash', 'Phase 2A Tester', 'Active', 1, 0)
  `).run(userId, `${userId}@phase2a.techtrekgt.test`);
}

const ACTIVE_LISTING_KEYS = [
  'sku', 'listing_id', 'title', 'price', 'quantity', 'quantity_sold',
  'buyer_shipping_cost', 'is_free_shipping', 'condition', 'status', 'image_url', 'listing_url'
];

describe('eBay Trading API Phase 2A: Sell Inventory reads with zero Trading XML fallback', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('active listings read Sell Inventory pages first and bound getOffers concurrency', async () => {
    const env = { EBAY_CLIENT_ID: 'phase2a-client-0000aaaa' };
    const pageOneSkus = Array.from({ length: 100 }, (_, i) => `INV-${String(i).padStart(3, '0')}`);
    const pageTwoSkus = ['INV-100', 'INV-101'];
    let offerInFlight = 0;
    let offerPeak = 0;
    const inventoryPages = [];
    const offerUrls = [];

    globalThis.fetch = async (url) => {
      const urlStr = String(url);

      if (urlStr.includes('/sell/inventory/v1/inventory_item?')) {
        inventoryPages.push(urlStr);
        const offset = Number(new URL(urlStr).searchParams.get('offset') || '0');
        const skus = offset === 0 ? pageOneSkus : pageTwoSkus;
        return jsonResponse({
          inventoryItems: skus.map(sku => ({
            sku,
            condition: 'USED_EXCELLENT',
            product: { title: `Inventory ${sku}`, imageUrls: [`http://i.ebayimg.com/${sku}.jpg`] },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          }))
        });
      }

      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        offerUrls.push(urlStr);
        offerInFlight++;
        if (offerInFlight > offerPeak) offerPeak = offerInFlight;
        await new Promise(r => setTimeout(r, 1));
        offerInFlight--;
        const sku = new URL(urlStr).searchParams.get('sku');
        if (sku === 'INV-000') {
          return jsonResponse({ offers: [{
            sku,
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '19.99' } },
            listing: { listingId: '400000000001', listingStatus: 'ACTIVE', soldQuantity: 0 }
          }] });
        }
        if (sku === 'INV-100') {
          return jsonResponse({ offers: [{
            sku,
            status: 'PUBLISHED',
            availableQuantity: 2,
            pricingSummary: { price: { value: '45.00' } },
            listing: { listingId: '400000000002', listingStatus: 'ACTIVE', soldQuantity: 0 }
          }] });
        }
        return jsonResponse({ offers: [] });
      }

      return jsonResponse({}, 404);
    };


    const listings = await fetchEbayActiveSellerListings(env, 'mock-token');

    assert.strictEqual(inventoryPages.length, 2, 'inventory_item must be paginated across two pages');
    assert.ok(inventoryPages[0].includes('limit=100') && inventoryPages[0].includes('offset=0'));
    assert.ok(inventoryPages[1].includes('offset=100'));
    assert.ok(offerUrls.length >= 102, 'one getOffers lookup per inventory SKU');
    assert.ok(offerUrls.every(u => u.includes('sku=')), 'getOffers must always be called with sku');
    assert.ok(offerUrls.every(u => !u.includes('listing_id=')), 'getOffers must never pass listing_id');
    assert.ok(offerPeak <= 4, `getOffers concurrency must be bounded to 4, saw ${offerPeak}`);
    assert.ok(offerPeak >= 2, `getOffers lookups should overlap, saw ${offerPeak}`);

    const inventoryListing = listings.find(l => l.listing_id === '400000000001');
    assert.ok(inventoryListing, 'inventory offer listing must be present');
    assert.strictEqual(inventoryListing.title, 'Inventory INV-000');
    assert.strictEqual(inventoryListing.price, 19.99);
    assert.strictEqual(inventoryListing.sku, 'INV-000');
    assert.strictEqual(inventoryListing.status, 'Listed');
    assert.strictEqual(inventoryListing.image_url, 'https://i.ebayimg.com/INV-000.jpg');
    assert.strictEqual(inventoryListing.listing_url, 'https://www.ebay.com/itm/400000000001');
    for (const key of ACTIVE_LISTING_KEYS) {
      assert.ok(Object.prototype.hasOwnProperty.call(inventoryListing, key), `inventory row must keep key ${key}`);
    }

    const secondPageListing = listings.find(l => l.listing_id === '400000000002');
    assert.ok(secondPageListing, 'second inventory page must be read');
    assert.strictEqual(secondPageListing.price, 45);
    assert.strictEqual(secondPageListing.quantity, 2);

    assert.strictEqual(listings.length, 102, 'only inventory-backed listings are returned');
    assert.strictEqual(listings.filter(l => l.listing_id === '400000000001').length, 1, 'no duplicate rows');
  });

  test('active listings reads run 100 percent on Sell Inventory REST with zero XML calls', async () => {
    const env = { EBAY_CLIENT_ID: 'phase2a-client-0001bbbb' };
    let tradingCalls = 0;

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/sell/inventory/v1/inventory_item?')) {
        return jsonResponse({ inventoryItems: [{ sku: 'INV-ONLY', product: { title: 'Inventory Only' } }] });
      }
      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        return jsonResponse({ offers: [{
          sku: 'INV-ONLY',
          status: 'PUBLISHED',
          pricingSummary: { price: { value: '12.00' } },
          listing: { listingId: '410000000001', listingStatus: 'ACTIVE' }
        }] });
      }
      if (urlStr.includes('ws/api.dll')) {
        tradingCalls++;
        return new Response('{}', { status: 200 });
      }
      return jsonResponse({}, 404);
    };

    const listings = await fetchEbayActiveSellerListings(env, 'mock-token');

    assert.strictEqual(tradingCalls, 0, 'active listings must never call ws/api.dll');
    assert.strictEqual(listings.length, 1);
    assert.strictEqual(listings[0].listing_id, '410000000001');
    assert.strictEqual(listings[0].price, 12);
    assert.strictEqual(listings[0].status, 'Listed');
  });


  test('fetchSingleEbayListing reads the Sell Inventory offer and inventory item when a local SKU exists', async () => {
    const db = createMockD1();
    seedUser(db, 'usr_p2a');
    db._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv_p2a_1', 'usr_p2a', 'INV-P2A-1', 100.0)
    `);
    db._raw.exec(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, status, platform, ebay_listing_id, sku)
      VALUES ('item_p2a_1', 'usr_p2a', 'inv_p2a_1', 'Local Item', 'Listed', 'eBay', '500000000001', 'LOCAL-SKU-1')
    `);
    const env = { DB: db, EBAY_CLIENT_ID: 'phase2a-client-0002cccc' };
    let xmlCalls = 0;
    const offerUrls = [];

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        offerUrls.push(urlStr);
        return jsonResponse({ offers: [{
          sku: 'LOCAL-SKU-1',
          status: 'PUBLISHED',
          availableQuantity: 1,
          categoryId: '213',
          listingPolicies: { fulfillmentPolicyId: 'pol_1' },
          pricingSummary: { price: { value: '75.00' } },
          listing: { listingId: '500000000001', listingStatus: 'ACTIVE', soldQuantity: 0, listingStartDate: '2026-11-02T10:00:00.000Z' }
        }] });
      }
      if (urlStr.includes('/sell/inventory/v1/inventory_item/LOCAL-SKU-1')) {
        return jsonResponse({
          sku: 'LOCAL-SKU-1',
          condition: 'USED_EXCELLENT',
          conditionDescription: 'Light wear on corners',
          product: {
            title: 'Inventory Single Listing Title',
            imageUrls: ['http://i.ebayimg.com/single-1.jpg'],
            aspects: { Athlete: ['Justin Herbert'], 'Certification Number': ['64528190'], Sport: ['Football'] }
          }
        });
      }
      if (urlStr.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonResponse({
          legacyItemId: '500000000001',
          title: 'Browse Title Ignored',
          condition: 'Used',
          conditionDescription: 'Browse condition note',
          categoryPath: 'Sports Mem, Cards & Fan Shop > Cards > Football Cards',
          shippingOptions: [{ shippingCostType: 'FIXED', shippingServiceCode: 'USPSGroundAdvantage', shippingCost: { value: '8.50' } }]
        });
      }
      if (urlStr.includes('/sell/marketing/v1/ad_campaign')) {
        return jsonResponse({ campaigns: [] });
      }
      if (urlStr.includes('ws/api.dll')) {
        xmlCalls++;
        return new Response('{}', { status: 200 });
      }
      return jsonResponse({}, 404);
    };

    const detail = await fetchSingleEbayListing(env, 'user-token', '500000000001');

    assert.ok(detail);
    assert.strictEqual(xmlCalls, 0, 'Inventory read must not touch the Trading GetItem XML path');
    assert.strictEqual(offerUrls.length, 1);
    assert.ok(offerUrls[0].includes('sku=LOCAL-SKU-1'));
    assert.ok(!offerUrls[0].includes('listing_id='));
    assert.strictEqual(detail.source, 'inventory');
    assert.strictEqual(detail.listing_id, '500000000001');
    assert.strictEqual(detail.title, 'Inventory Single Listing Title');
    assert.strictEqual(detail.price, 75);
    assert.strictEqual(detail.sku, 'LOCAL-SKU-1');
    assert.strictEqual(detail.status, 'Listed');
    assert.strictEqual(detail.raw_status, 'Active');
    assert.strictEqual(detail.quantity, 1);
    assert.strictEqual(detail.quantity_sold, 0);
    assert.strictEqual(detail.date_listed, '2026-11-02');
    assert.strictEqual(detail.category_id, '213');
    assert.strictEqual(detail.category_name, 'Sports Mem, Cards & Fan Shop > Cards > Football Cards');
    assert.strictEqual(detail.condition, 'Used');
    assert.strictEqual(detail.condition_description, 'Browse condition note');
    assert.strictEqual(detail.is_free_shipping, false);
    assert.strictEqual(detail.buyer_shipping_cost, 8.5);
    assert.strictEqual(detail.image_url, 'https://i.ebayimg.com/single-1.jpg');
    assert.strictEqual(detail.picture_urls[0], 'https://i.ebayimg.com/single-1.jpg');
    assert.strictEqual(detail.specifics.athlete, 'Justin Herbert');
    assert.strictEqual(detail.specifics.cert_number, '64528190');
    assert.strictEqual(detail.specifics.sport, 'Football');
    assert.strictEqual(detail.localized_aspects.length, 3);
    assert.strictEqual(detail.listing_url, 'https://www.ebay.com/itm/500000000001');
    for (const key of ['platform_fee_pct', 'platform_flat_fee', 'category_tier', 'shipping_service', 'listing_type', 'promoted_rate']) {
      assert.notStrictEqual(detail[key], undefined, `detail must keep key ${key}`);
    }
  });


  test('fetchEbayItemSnapshot falls back to Sell Inventory on Browse 404', async () => {
    const db = createMockD1();
    seedUser(db, 'usr_p2a_snap');
    db._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv_p2a_2', 'usr_p2a_snap', 'INV-P2A-2', 100.0)
    `);
    db._raw.exec(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, status, platform, ebay_listing_id, sku)
      VALUES ('item_p2a_2', 'usr_p2a_snap', 'inv_p2a_2', 'Snapshot Item', 'Listed', 'eBay', '500000000002', 'LOCAL-SKU-2')
    `);
    const encAccess = await encryptToken('phase2a-access-token', TEST_TOKEN_ENCRYPTION_KEY);
    const encRefresh = await encryptToken('phase2a-refresh-token', TEST_TOKEN_ENCRYPTION_KEY);
    const futureExp = new Date(Date.now() + 3600 * 1000).toISOString();
    db._raw.exec(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('tok_p2a_2', 'usr_p2a_snap', '${encAccess}', '${encRefresh}', '${futureExp}', '${futureExp}', 'sell.inventory.readonly')
    `);
    const env = {
      DB: db,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'phase2a-client-0003dddd',
      EBAY_CLIENT_SECRET: 'phase2a-secret-0003'
    };
    let xmlCalls = 0;

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/identity/v1/oauth2/token')) {
        return jsonResponse({ access_token: 'phase2a-app-token', expires_in: 7200 });
      }
      if (urlStr.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonResponse({ errors: [{ errorId: 11001, message: 'Item not found or ended' }] }, 404);
      }
      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        return jsonResponse({ offers: [{
          sku: 'LOCAL-SKU-2',
          status: 'PUBLISHED',
          availableQuantity: 1,
          pricingSummary: { price: { value: '64.50' } },
          listing: { listingId: '500000000002', listingStatus: 'ENDED', soldQuantity: 0 }
        }] });
      }
      if (urlStr.includes('/sell/inventory/v1/inventory_item/LOCAL-SKU-2')) {
        return jsonResponse({
          sku: 'LOCAL-SKU-2',
          condition: 'USED_GOOD',
          product: {
            title: 'Ended Inventory Draft Helmet',
            imageUrls: ['https://i.ebayimg.com/ended-2.jpg'],
            aspects: { Player: ['Brian Urlacher'] }
          }
        });
      }
      if (urlStr.includes('/sell/marketing/v1/ad_campaign')) return jsonResponse({ campaigns: [] });
      if (urlStr.includes('/sell/account/v1/fulfillment_policy')) return jsonResponse({ fulfillmentPolicies: [] });
      if (urlStr.includes('ws/api.dll')) {
        xmlCalls++;
        return new Response('{}', { status: 200 });
      }
      return jsonResponse({}, 404);
    };

    const snapshot = await fetchEbayItemSnapshot(env, { listingId: '500000000002', userId: 'usr_p2a_snap' });

    assert.strictEqual(snapshot.success, true);
    assert.strictEqual(snapshot.source, 'inventory');
    assert.strictEqual(snapshot.fallback_reason, 'browse_404_ended_or_draft');
    assert.strictEqual(snapshot.legacyItemId, '500000000002');
    assert.strictEqual(snapshot.title, 'Ended Inventory Draft Helmet');
    assert.strictEqual(snapshot.price, 64.5);
    assert.strictEqual(snapshot.sku, 'LOCAL-SKU-2');
    assert.strictEqual(snapshot.status, 'Unsold');
    assert.strictEqual(snapshot.raw_status, 'Ended');
    assert.strictEqual(snapshot.image_url, 'https://i.ebayimg.com/ended-2.jpg');
    assert.deepStrictEqual(snapshot.localizedAspects, [{ name: 'Player', value: 'Brian Urlacher' }]);
    assert.strictEqual(xmlCalls, 0, 'ws/api.dll must never be called');
  });

  test('fetchEbayItemSnapshot keeps condition separate from listing status when the inventory condition is absent', async () => {
    const db = createMockD1();
    seedUser(db, 'usr_p2a_cond');
    db._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv_p2a_3', 'usr_p2a_cond', 'INV-P2A-3', 50.0)
    `);
    db._raw.exec(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, status, platform, ebay_listing_id, sku)
      VALUES ('item_p2a_3', 'usr_p2a_cond', 'inv_p2a_3', 'Conditionless Active Item', 'Listed', 'eBay', '500000000003', 'LOCAL-SKU-3')
    `);
    const encAccess = await encryptToken('phase2a-access-token-3', TEST_TOKEN_ENCRYPTION_KEY);
    const encRefresh = await encryptToken('phase2a-refresh-token-3', TEST_TOKEN_ENCRYPTION_KEY);
    const futureExp = new Date(Date.now() + 3600 * 1000).toISOString();
    db._raw.exec(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('tok_p2a_3', 'usr_p2a_cond', '${encAccess}', '${encRefresh}', '${futureExp}', '${futureExp}', 'sell.inventory.readonly')
    `);
    const env = {
      DB: db,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'phase2a-client-0003dddd',
      EBAY_CLIENT_SECRET: 'phase2a-secret-0003'
    };

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/identity/v1/oauth2/token')) {
        return jsonResponse({ access_token: 'phase2a-app-token', expires_in: 7200 });
      }
      if (urlStr.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonResponse({ errors: [{ errorId: 11001, message: 'Item not found or ended' }] }, 404);
      }
      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        return jsonResponse({ offers: [{
          sku: 'LOCAL-SKU-3',
          status: 'PUBLISHED',
          availableQuantity: 1,
          pricingSummary: { price: { value: '42.00' } },
          listing: { listingId: '500000000003', listingStatus: 'ACTIVE', soldQuantity: 0 }
        }] });
      }
      if (urlStr.includes('/sell/inventory/v1/inventory_item/LOCAL-SKU-3')) {
        return jsonResponse({
          sku: 'LOCAL-SKU-3',
          product: {
            title: 'Conditionless Active Item',
            imageUrls: ['https://i.ebayimg.com/cond-3.jpg'],
            aspects: {}
          }
        });
      }
      if (urlStr.includes('/sell/marketing/v1/ad_campaign')) return jsonResponse({ campaigns: [] });
      if (urlStr.includes('/sell/account/v1/fulfillment_policy')) return jsonResponse({ fulfillmentPolicies: [] });
      return jsonResponse({}, 404);
    };

    const snapshot = await fetchEbayItemSnapshot(env, { listingId: '500000000003', userId: 'usr_p2a_cond' });

    assert.strictEqual(snapshot.success, true);
    assert.strictEqual(snapshot.source, 'inventory');
    assert.strictEqual(snapshot.condition, null, 'condition must be null when eBay has no inventory condition, never the listing status');
    assert.notStrictEqual(snapshot.condition, 'Active');
    assert.strictEqual(snapshot.status, 'Listed');
    assert.strictEqual(snapshot.raw_status, 'Active');
  });


  test('fetchEbayItemSnapshot returns 404 when neither Browse nor Sell Inventory resolves the listing', async () => {
    const db = createMockD1();
    seedUser(db, 'usr_p2a_off');
    const encAccess = await encryptToken('phase2a-access-token-5', TEST_TOKEN_ENCRYPTION_KEY);
    const encRefresh = await encryptToken('phase2a-refresh-token-5', TEST_TOKEN_ENCRYPTION_KEY);
    const futureExp = new Date(Date.now() + 3600 * 1000).toISOString();
    db._raw.exec(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('tok_p2a_5', 'usr_p2a_off', '${encAccess}', '${encRefresh}', '${futureExp}', '${futureExp}', 'sell.inventory.readonly')
    `);
    const env = {
      DB: db,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'phase2a-client-0004eeee',
      EBAY_CLIENT_SECRET: 'phase2a-secret-0004'
    };
    let xmlCalls = 0;

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/identity/v1/oauth2/token')) {
        return jsonResponse({ access_token: 'phase2a-app-token-5', expires_in: 7200 });
      }
      if (urlStr.includes('/buy/browse/v1/item/')) {
        return jsonResponse({ errors: [{ errorId: 11001 }] }, 404);
      }
      if (urlStr.includes('ws/api.dll')) {
        xmlCalls++;
        return new Response('{}', { status: 200 });
      }
      return jsonResponse({}, 404);
    };

    await assert.rejects(
      () => fetchEbayItemSnapshot(env, { listingId: '500000000009', userId: 'usr_p2a_off' }),
      (err) => Boolean(err) && err.statusCode === 404
    );
    assert.strictEqual(xmlCalls, 0, 'ws/api.dll must never be called');
  });

  test('fetchSingleEbayListing uses Browse API details when no local SKU exists', async () => {
    const env = { EBAY_CLIENT_ID: 'phase2a-client-0005ffff' };
    let xmlCalls = 0;

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonResponse({
          legacyItemId: '600000000001',
          title: 'Browse Only Listing',
          price: { value: '123.45' },
          condition: 'New',
          categoryPath: 'Collectibles > Sports > Cards',
          localizedAspects: [{ name: 'Sport', value: 'Basketball' }],
          image: { imageUrl: 'http://i.ebayimg.com/browse-1.jpg' },
          shippingOptions: [{ shippingCostType: 'FREE' }]
        });
      }
      if (urlStr.includes('/sell/marketing/v1/ad_campaign')) {
        return jsonResponse({ campaigns: [] });
      }
      if (urlStr.includes('ws/api.dll')) {
        xmlCalls++;
        return new Response('{}', { status: 200 });
      }
      return jsonResponse({}, 404);
    };

    const detail = await fetchSingleEbayListing(env, 'user-token', '600000000001');

    assert.ok(detail);
    assert.strictEqual(xmlCalls, 0, 'ws/api.dll must never be called');
    assert.strictEqual(detail.source, 'browse');
    assert.strictEqual(detail.listing_id, '600000000001');
    assert.strictEqual(detail.title, 'Browse Only Listing');
    assert.strictEqual(detail.price, 123.45);
    assert.strictEqual(detail.category_name, 'Collectibles > Sports > Cards');
    assert.strictEqual(detail.specifics.sport, 'Basketball');
    assert.strictEqual(detail.is_free_shipping, true);
    assert.strictEqual(detail.buyer_shipping_cost, 0);
    assert.strictEqual(detail.image_url, 'https://i.ebayimg.com/browse-1.jpg');
  });
});


