import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { onRequestPost } from '../functions/api/ebay/sync-all.js';
import { fetchSingleEbayListing } from '../functions/api/ebay/tokenHelper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_TOKEN_ENCRYPTION_KEY = 'test-dedicated-token-encryption-key-32b';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec("ALTER TABLE users ADD COLUMN amazon_api_token TEXT;");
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
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

describe('[HIGH-8] eBay sync-all Bounded Concurrency & Campaign Cache Reuse', () => {
  let mockDb;
  let env;
  const testUserId = 'usr_sync_all_concurrency_01';
  let authCookie;
  let originalFetch;

  beforeEach(async () => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'test-ebay-client-id',
      EBAY_CLIENT_SECRET: 'test-ebay-client-secret'
    };

    // Seed test user
    mockDb._raw.exec(`
      INSERT INTO users (id, email, password_hash, name, role, token_version)
      VALUES ('${testUserId}', 'sync_tester@techtrekgt.test', 'salt:310000:hash', 'Sync Tester', 'user', 0);
    `);

    // Seed valid eBay OAuth token
    const encryptedAccess = await encryptToken('valid_ebay_access_token_high8', TEST_TOKEN_ENCRYPTION_KEY);
    const encryptedRefresh = await encryptToken('valid_ebay_refresh_token_high8', TEST_TOKEN_ENCRYPTION_KEY);
    mockDb._raw.exec(`
      INSERT INTO ebay_oauth_tokens (
        id, user_id, access_token, refresh_token,
        access_token_exp, refresh_token_exp, scopes, connected_at, last_refreshed_at
      ) VALUES (
        'tok_high8', '${testUserId}', '${encryptedAccess}', '${encryptedRefresh}',
        datetime('now', '+1 hour'), datetime('now', '+1 year'), 'sell.inventory sell.fulfillment', datetime('now'), datetime('now')
      );
    `);

    // Create session JWT cookie
    const token = await createToken({ userId: testUserId, email: 'sync_tester@techtrekgt.test' }, TEST_JWT_SECRET);
    authCookie = `auth_token=${token}`;

    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('20 linked items batch sync executes with bounded concurrency (<=3) and campaign cache reuse', async () => {
    // Seed an invoice and 20 linked items in auction_items
    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv_high8', '${testUserId}', 'INV-H8-01', 500.0);
    `);

    const TOTAL_ITEMS = 20;
    for (let i = 1; i <= TOTAL_ITEMS; i++) {
      const pad = String(i).padStart(2, '0');
      const listingId = `1000000000${pad}`;
      const sku = `SKU-H8-${pad}`;
      mockDb._raw.exec(`
        INSERT INTO auction_items (
          id, user_id, invoice_id, item_name, unit_price, true_total_cost,
          status, platform, ebay_listing_id, sku, ebay_promoted_rate, target_margin_pct
        ) VALUES (
          'item_h8_${pad}', '${testUserId}', 'inv_high8', 'Test Sports Card #${pad}', 10.0, 12.50,
          'Listed', 'eBay', '${listingId}', '${sku}', NULL, 0.20
        );
      `);
    }

    // Instrumentation for fetch monitoring
    let currentInFlight = 0;
    let peakInFlight = 0;
    let marketingCampaignListCalls = 0;
    let marketingAdCalls = 0;
    let getItemCalls = 0;
    let recentOrderCalls = 0;
    let activeSellerListCalls = 0;

    globalThis.fetch = async (url, options = {}) => {
      const urlStr = String(url);
      currentInFlight++;
      if (currentInFlight > peakInFlight) {
        peakInFlight = currentInFlight;
      }

      // Small async yield to allow concurrency overlap detection
      await new Promise(r => setTimeout(r, 10));

      try {
        // 1. Sell Inventory inventory_item page
        if (urlStr.includes('/sell/inventory/v1/inventory_item?')) {
          activeSellerListCalls++;
          const inventoryItems = [];
          for (let i = 1; i <= TOTAL_ITEMS; i++) {
            const pad = String(i).padStart(2, '0');
            inventoryItems.push({
              sku: `SKU-H8-${pad}`,
              condition: 'USED_EXCELLENT',
              product: {
                title: `Test Sports Trading Card #${pad}`,
                imageUrls: ['https://i.ebayimg.com/images/g/test/s-l500.jpg']
              },
              availability: { shipToLocationAvailability: { quantity: 1 } }
            });
          }
          return new Response(JSON.stringify({ inventoryItems }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        // 1b. Sell Inventory getOffers by SKU
        if (urlStr.includes('/sell/inventory/v1/offer?')) {
          const sku = new URL(urlStr).searchParams.get('sku') || '';
          const pad = sku.replace('SKU-H8-', '');
          return new Response(JSON.stringify({
            offers: [{
              offerId: `OFFER-H8-${pad}`,
              sku,
              status: 'PUBLISHED',
              availableQuantity: 1,
              pricingSummary: { price: { currency: 'USD', value: '49.99' } },
              listing: { listingId: `1000000000${pad}`, listingStatus: 'ACTIVE', soldQuantity: 0 }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        // 2. eBay Recent Orders (Fulfillment API)
        if (urlStr.includes('/sell/fulfillment/v1/order')) {
          recentOrderCalls++;
          return new Response(JSON.stringify({ orders: [], total: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        // 3. Sell Inventory inventory_item by SKU
        if (urlStr.includes('/sell/inventory/v1/inventory_item/SKU-H8-')) {
          getItemCalls++;
          const sku = decodeURIComponent(urlStr.split('/inventory_item/')[1].split('?')[0]);
          const pad = sku.replace('SKU-H8-', '');
          return new Response(JSON.stringify({
            sku,
            condition: 'USED_EXCELLENT',
            product: {
              title: `Test Sports Trading Card #${pad}`,
              imageUrls: ['https://i.ebayimg.com/images/g/test/s-l500.jpg']
            },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        // 4. eBay Marketing API - Campaigns list
        if (urlStr.includes('/sell/marketing/v1/ad_campaign?limit=')) {
          marketingCampaignListCalls++;
          return new Response(JSON.stringify({
            campaigns: [
              {
                campaignId: 'camp_sports_cards_001',
                campaignName: 'Sports Cards Standard Campaign',
                fundingStrategy: { bidPercentage: '7.5' }
              }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        // 5. eBay Marketing API - Campaign ads
        if (urlStr.includes('/sell/marketing/v1/ad_campaign/camp_sports_cards_001/ad')) {
          marketingAdCalls++;
          return new Response(JSON.stringify({
            ads: [
              {
                adId: 'ad_01',
                listingId: '100000000001',
                bidPercentage: '7.5'
              }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        return new Response(JSON.stringify({ error: 'Not found', url: urlStr }), { status: 404 });
      } finally {
        currentInFlight--;
      }
    };

    // Execute sync-all request
    const request = new Request('https://outpost.techtrekgt.com/api/ebay/sync-all', {
      method: 'POST',
      headers: {
        Cookie: authCookie,
        'Content-Type': 'application/json'
      }
    });

    const response = await onRequestPost({ request, env });
    assert.strictEqual(response.status, 200);

    const data = await response.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.total_linked, 20);
    assert.strictEqual(data.updated_count, 20);
    assert.strictEqual(data.sold_recorded_count, 0);

    // Verify Concurrency stays bounded: sync-all item processing is capped at 3, the initial
    // listings plus orders pair is 2, and the active listing read caps per-SKU getOffers lookups
    // at 4 (overlapping one in-flight orders call), so the global peak must never exceed 5.
    assert.ok(
      peakInFlight <= 5,
      `Expected peak concurrent fetch requests to stay bounded (<= 5), but was ${peakInFlight}`
    );

    // Verify Marketing API call counts stay bounded (no per-item fan-out)
    assert.ok(
      marketingCampaignListCalls <= 1,
      `Expected marketing campaigns list calls <= 1, got ${marketingCampaignListCalls}`
    );

    assert.ok(
      marketingAdCalls <= 1,
      `Expected marketing ad subrequests to be bounded (<=1), but was called ${marketingAdCalls} times`
    );

    // Verify all 20 items stayed Listed and Outpost-only/shared fields were NOT overwritten by pull
    const updatedRows = mockDb._raw.prepare(
      `SELECT * FROM auction_items WHERE user_id = ? ORDER BY id ASC`
    ).all(testUserId);

    assert.strictEqual(updatedRows.length, 20);
    for (const item of updatedRows) {
      assert.strictEqual(item.status, 'Listed');
      assert.strictEqual(item.listing_status, 'Active');
      assert.strictEqual(item.current_list_price, null, 'Pull must not overwrite shared current_list_price');
      assert.strictEqual(item.min_sell_price, 0, 'Pull must not overwrite Outpost-only min_sell_price');
    }
  });

  test('Direct fetchSingleEbayListing caches ad-level and campaign rates across items', async () => {
    const campaignCache = new Map();
    let campaignListCalls = 0;
    let campaignAdCalls = 0;

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        const id = new URL(urlStr).searchParams.get('legacy_item_id');
        return new Response(JSON.stringify({
          legacyItemId: id,
          title: 'Browse Card Listing',
          price: { value: '25.00', currency: 'USD' },
          condition: 'Used'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/sell/marketing/v1/ad_campaign?limit=')) {
        campaignListCalls++;
        return new Response(JSON.stringify({
          campaigns: [
            {
              campaignId: 'camp_multi_01',
              fundingStrategy: { bidPercentage: '8.2' }
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/sell/marketing/v1/ad_campaign/camp_multi_01/ad')) {
        campaignAdCalls++;
        return new Response(JSON.stringify({
          ads: [
            { listingId: '999000000001', bidPercentage: '8.2' },
            { listingId: '999000000002', bidPercentage: '9.0' }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response('{}', { status: 200 });
    };

    // Item 1: Fetches campaign & ads, populating campaignCache
    const detail1 = await fetchSingleEbayListing(env, 'mock_token', '999000000001', campaignCache);
    assert.strictEqual(detail1.promoted_rate, 8.2);
    assert.strictEqual(campaignListCalls, 1);
    assert.strictEqual(campaignAdCalls, 1);

    // Item 2: Same campaign, passed the same campaignCache
    const detail2 = await fetchSingleEbayListing(env, 'mock_token', '999000000002', campaignCache);
    // Uses cached ad rate (9.0%) without any new Marketing API fetch calls!
    assert.strictEqual(detail2.promoted_rate, 9.0);
    assert.strictEqual(campaignListCalls, 1, 'Should NOT re-fetch campaign list');
    assert.strictEqual(campaignAdCalls, 1, 'Should NOT re-fetch campaign ads');
  });

  test('Reconciles sold orders concurrently alongside active listings', async () => {
    // Seed 10 items, 2 of which have sold orders in recentOrders
    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv_sold_test', '${testUserId}', 'INV-SOLD-01', 200.0);
    `);

    for (let i = 1; i <= 10; i++) {
      const pad = String(i).padStart(2, '0');
      mockDb._raw.exec(`
        INSERT INTO auction_items (
          id, user_id, invoice_id, item_name, unit_price, true_total_cost,
          status, platform, ebay_listing_id, sku, current_list_price
        ) VALUES (
          'item_sold_${pad}', '${testUserId}', 'inv_sold_test', 'Sold Card #${pad}', 10.0, 12.0,
          'Listed', 'eBay', '2000000000${pad}', 'SKU-SOLD-${pad}', 30.0
        );
      `);
    }

    globalThis.fetch = async (url) => {
      const urlStr = String(url);

      // Orders endpoint returns orders for item 01 and item 02
      if (urlStr.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({
          orders: [
            {
              orderId: 'EBAY-ORD-01',
              creationDate: '2026-09-25T14:30:00.000Z',
              buyer: { username: 'collector_alpha' },
              orderPaymentStatus: 'PAID',
              lineItems: [
                {
                  legacyItemId: '200000000001',
                  lineItemCost: { value: '35.00', currency: 'USD' }
                }
              ]
            },
            {
              orderId: 'EBAY-ORD-02',
              creationDate: '2026-09-26T10:15:00.000Z',
              buyer: { username: 'collector_beta' },
              orderPaymentStatus: 'PAID',
              lineItems: [
                {
                  legacyItemId: '200000000002',
                  lineItemCost: { value: '42.00', currency: 'USD' }
                }
              ]
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      // Active listings (Sell Inventory inventory_item page plus per-SKU offers)
      if (urlStr.includes('/sell/inventory/v1/inventory_item?')) {
        const inventoryItems = [];
        for (let i = 3; i <= 10; i++) {
          const pad = String(i).padStart(2, '0');
          inventoryItems.push({
            sku: `SKU-SOLD-${pad}`,
            condition: 'USED_EXCELLENT',
            product: { title: `Sold Card #${pad}` },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          });
        }
        return new Response(JSON.stringify({ inventoryItems }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (urlStr.includes('/sell/inventory/v1/offer?')) {
        const sku = new URL(urlStr).searchParams.get('sku') || '';
        const pad = sku.replace('SKU-SOLD-', '');
        const isActive = Number(pad) >= 3 && Number(pad) <= 10;
        return new Response(JSON.stringify({
          offers: isActive ? [{
            offerId: `OFFER-SOLD-${pad}`,
            sku,
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { currency: 'USD', value: '30.00' } },
            listing: { listingId: `2000000000${pad}`, listingStatus: 'ACTIVE', soldQuantity: 0 }
          }] : []
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const request = new Request('https://outpost.techtrekgt.com/api/ebay/sync-all', {
      method: 'POST',
      headers: { Cookie: authCookie }
    });

    const response = await onRequestPost({ request, env });
    assert.strictEqual(response.status, 200);

    const data = await response.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.total_linked, 10);
    assert.strictEqual(data.sold_recorded_count, 2, 'Two exact paid non-canceled orders should auto-record sales');
    assert.strictEqual(data.conflict_count, 0, 'Exact paid non-canceled orders must not park conflicts');

    // Verify item 01 and 02 transitioned to Sold with real order prices and item 03 remains Listed
    const item1 = mockDb._raw.prepare('SELECT status, listing_status, quantity, actual_sell_price FROM auction_items WHERE id = ?').get('item_sold_01');
    const item2 = mockDb._raw.prepare('SELECT status, listing_status, quantity, actual_sell_price FROM auction_items WHERE id = ?').get('item_sold_02');
    const item3 = mockDb._raw.prepare('SELECT status, actual_sell_price FROM auction_items WHERE id = ?').get('item_sold_03');

    assert.strictEqual(item1.status, 'Sold');
    assert.strictEqual(item1.listing_status, 'Sold');
    assert.strictEqual(item1.quantity, 0);
    assert.strictEqual(item1.actual_sell_price, 35.00);
    assert.strictEqual(item2.status, 'Sold');
    assert.strictEqual(item2.listing_status, 'Sold');
    assert.strictEqual(item2.quantity, 0);
    assert.strictEqual(item2.actual_sell_price, 42.00);
    assert.strictEqual(item3.status, 'Listed');
    const sale1 = mockDb._raw.prepare("SELECT gross_sale_price FROM auction_sales WHERE item_id = 'item_sold_01'").get();
    const sale2 = mockDb._raw.prepare("SELECT gross_sale_price FROM auction_sales WHERE item_id = 'item_sold_02'").get();
    assert.ok(sale1 && sale1.gross_sale_price === 35.00);
    assert.ok(sale2 && sale2.gross_sale_price === 42.00);
  });

  test('User with zero linked items returns success with zero counts immediately', async () => {
    const emptyUserId = 'usr_empty_inventory_01';
    mockDb._raw.exec(`
      INSERT INTO users (id, email, password_hash, name, role, token_version)
      VALUES ('${emptyUserId}', 'empty@techtrekgt.test', 'salt:310000:hash', 'Empty User', 'user', 0);
    `);

    const emptyToken = await createToken({ userId: emptyUserId, email: 'empty@techtrekgt.test' }, TEST_JWT_SECRET);
    const request = new Request('https://outpost.techtrekgt.com/api/ebay/sync-all', {
      method: 'POST',
      headers: { Cookie: `auth_token=${emptyToken}` }
    });

    const response = await onRequestPost({ request, env });
    assert.strictEqual(response.status, 200);

    const data = await response.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.total_linked, 0);
    assert.strictEqual(data.updated_count, 0);
    assert.strictEqual(data.sold_recorded_count, 0);
  });
});
