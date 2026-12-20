import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as itemSnapshotHandler } from '../functions/api/ebay/item-snapshot.js';
import { onRequestGet as taxonomySuggestHandler } from '../functions/api/ebay/taxonomy/suggest.js';
import { onRequestGet as taxonomyAspectsHandler } from '../functions/api/ebay/taxonomy/aspects.js';
import { onRequestGet as accountPoliciesHandler } from '../functions/api/ebay/account-policies.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import {
  resolveLiveEbayListingId,
  upsertSpecLine,
  mergeAspectsIntoSpecs,
  mapOutpostItemToTaxonomyAspects,
  buildLiveEbayDiffFields,
  computeCompsSummary
} from '../src/utils/ebayEnrichment.js';
import * as auctionApi from '../src/utils/auctionApi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_ENC_KEY = 'test-encryption-key-32-bytes-minimum-length!';
const USER_ID = 'usr-phase3-tester';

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
    }
  };
}

function createMockKV(options = {}) {
  const store = new Map();
  return {
    _store: store,
    async get(key, opts) {
      if (options.throwOnGet) throw new Error('Simulated KV read outage');
      const entry = store.get(key);
      if (!entry) return null;
      return opts?.type === 'json' ? JSON.parse(entry.value) : entry.value;
    },
    async put(key, value, opts = {}) {
      if (options.throwOnPut) throw new Error('Simulated KV write outage');
      store.set(key, { value: String(value), expirationTtl: opts.expirationTtl || null });
    }
  };
}

describe('Phase 3: eBay Live Snapshot, Taxonomy, Business Policies & Pure Enrichment Helpers', () => {
  let mockDb;
  let authToken;
  let originalFetch;
  let clientCounter = 0;

  beforeEach(async () => {
    clientCounter++;
    originalFetch = globalThis.fetch;
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, token_version)
      VALUES (?, ?, 'hash', 'Phase3 Tester', 'Active', 1, 1)
    `).run(USER_ID, 'phase3@techtrek.test');

    const encAccess = await encryptToken('user-oauth-access-token', TEST_ENC_KEY);
    const encRefresh = await encryptToken('user-oauth-refresh-token', TEST_ENC_KEY);
    const futureAccess = new Date(Date.now() + 3600 * 1000).toISOString();
    const futureRefresh = new Date(Date.now() + 86400 * 30 * 1000).toISOString();
    mockDb._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (user_id, ebay_user_id, scopes, access_token, refresh_token, access_token_exp, refresh_token_exp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(USER_ID, 'seller_user_1', 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.account.readonly', encAccess, encRefresh, futureAccess, futureRefresh);

    authToken = await createToken({ userId: USER_ID, email: 'phase3@techtrek.test', tv: 1 }, TEST_JWT_SECRET);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function makeEnv(kv = createMockKV(), idSuffix = String(clientCounter).padStart(4, '0')) {
    return {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
      EBAY_CLIENT_ID: `test-client-id-${idSuffix}`,
      EBAY_CLIENT_SECRET: 'test-client-secret',
      RATE_LIMIT_KV: kv
    };
  }

  function makeReq(pathAndQuery, cookie = `auth_token=${authToken}`) {
    return new Request(`https://techtrekgt.com/outpost${pathAndQuery}`, {
      method: 'GET',
      headers: cookie ? { Cookie: cookie } : {}
    });
  }

  it('rejects unauthenticated requests with 401 across all Phase 3 endpoints', async () => {
    const env = makeEnv();
    const r1 = await itemSnapshotHandler({ request: makeReq('/api/ebay/item-snapshot?listing_id=123456789012', ''), env });
    const r2 = await taxonomySuggestHandler({ request: makeReq('/api/ebay/taxonomy/suggest?q=helmet', ''), env });
    const r3 = await taxonomyAspectsHandler({ request: makeReq('/api/ebay/taxonomy/aspects?category_id=27272', ''), env });
    const r4 = await accountPoliciesHandler({ request: makeReq('/api/ebay/account-policies', ''), env });

    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 401);
    assert.equal(r4.status, 401);
  });

  it('GET /api/ebay/item-snapshot returns Browse snapshot via Application Client Credentials token', async () => {
    const kv = createMockKV();
    const env = makeEnv(kv, 'browse01');
    const calls = [];

    globalThis.fetch = async (url, opts) => {
      calls.push({ url: String(url), method: opts?.method || 'GET' });
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-token-xyz', expires_in: 7200 }), { status: 200 });
      }
      if (String(url).includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return new Response(JSON.stringify({
          itemId: 'v1|336816297681|0',
          legacyItemId: '336816297681',
          title: 'Mike Singletary Dan Hampton Signed Chicago Bears Mini Helmet JSA COA',
          price: { value: '129.95', currency: 'USD' },
          condition: 'New without tags',
          conditionDescription: 'Clean display condition, JSA witnessed.',
          categoryId: '27272',
          categoryPath: 'Sports Mem, Cards & Fan Shop > Autographs-Original > Football-NFL > Helmets',
          localizedAspects: [
            { name: 'Player', value: 'Mike Singletary' },
            { name: 'Autograph Authentication', value: 'James Spence Authentication (JSA)' }
          ],
          image: { imageUrl: 'http://i.ebayimg.com/images/g/abc/s-l1600.jpg' },
          shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '9.95', currency: 'USD' } }]
        }), { status: 200 });
      }
      return new Response('Unexpected URL', { status: 500 });
    };

    const res = await itemSnapshotHandler({
      request: makeReq('/api/ebay/item-snapshot?listing_id=336816297681'),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, 'browse');
    assert.equal(body.legacyItemId, '336816297681');
    assert.equal(body.price, 129.95);
    assert.equal(body.categoryId, '27272');
    assert.equal(body.image_url, 'https://i.ebayimg.com/images/g/abc/s-l1600.jpg');
    assert.equal(body.buyer_shipping_cost, 9.95);
    assert.equal(body.localizedAspects.length, 2);
    assert.ok(kv._store.has('ebay_app_token:v1:prod'), 'Application token cached under prefixed KV key');
    assert.equal(calls.length, 2);
  });

  it('GET /api/ebay/item-snapshot falls back to Sell Inventory when Browse returns 404 (Guardrail #3)', async () => {
    const kv = createMockKV();
    const env = makeEnv(kv, 'fallback02');
    const calls = [];

    mockDb._raw.exec(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref)
      VALUES ('inv-p3-snap', '${USER_ID}', 'INV-P3-SNAP')
    `);
    mockDb._raw.exec(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, status, platform, ebay_listing_id, sku
      ) VALUES (
        'item-p3-snap', '${USER_ID}', 'inv-p3-snap', 'Ended Draft Mini Helmet Signed', 'Listed', 'eBay', '336766695532', 'P3-HELMET-1'
      )
    `);

    globalThis.fetch = async (url, opts) => {
      calls.push({ url: String(url), headers: opts?.headers || {} });
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-token-404', expires_in: 7200 }), { status: 200 });
      }
      if (String(url).includes('/buy/browse/v1/item/')) {
        return new Response(JSON.stringify({ errors: [{ errorId: 11001, message: 'Item not found or ended' }] }), { status: 404 });
      }
      if (String(url).includes('/sell/inventory/v1/offer?')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: 'OFFER-P3-1',
            sku: 'P3-HELMET-1',
            status: 'PUBLISHED',
            availableQuantity: 1,
            categoryId: '27272',
            pricingSummary: { price: { currency: 'USD', value: '89.00' } },
            listing: { listingId: '336766695532', listingStatus: 'ENDED', soldQuantity: 0 }
          }],
          total: 1
        }), { status: 200 });
      }
      if (String(url).includes('/sell/inventory/v1/inventory_item/P3-HELMET-1')) {
        return new Response(JSON.stringify({
          sku: 'P3-HELMET-1',
          condition: 'USED_EXCELLENT',
          product: {
            title: 'Ended Draft Mini Helmet Signed',
            imageUrls: ['https://i.ebayimg.com/images/g/ended/s-l1600.jpg'],
            aspects: { Player: ['Brian Urlacher'], Sport: ['Football'] }
          }
        }), { status: 200 });
      }
      if (String(url).includes('/sell/marketing/v1/ad_campaign')) {
        return new Response(JSON.stringify({ campaigns: [] }), { status: 200 });
      }
      if (String(url).includes('/sell/account/v1/fulfillment_policy')) {
        return new Response(JSON.stringify({ fulfillmentPolicies: [] }), { status: 200 });
      }
      if (String(url).includes('/commerce/taxonomy/v1/category_tree/0')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response('Unexpected', { status: 500 });
    };

    const res = await itemSnapshotHandler({
      request: makeReq('/api/ebay/item-snapshot?listing_id=https://www.ebay.com/itm/336766695532'),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, 'inventory');
    assert.equal(body.fallback_reason, 'browse_404_ended_or_draft');
    assert.equal(body.legacyItemId, '336766695532');
    assert.equal(body.title, 'Ended Draft Mini Helmet Signed');
    assert.equal(body.price, 89);
    assert.equal(body.categoryId, '27272');
    assert.equal(body.raw_status, 'Ended');
    assert.deepEqual(body.localizedAspects, [
      { name: 'Player', value: 'Brian Urlacher' },
      { name: 'Sport', value: 'Football' }
    ]);
    assert.ok(calls.every(c => !c.url.includes('/ws/api.dll')), 'Trading XML must never be called');
  });

  it('GET /api/ebay/item-snapshot returns 429 cleanly on eBay rate limit and 504 on timeout', async () => {
    const env = makeEnv(createMockKV(), 'rate429');

    globalThis.fetch = async (url) => {
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-tok', expires_in: 7200 }), { status: 200 });
      }
      return new Response('Rate limited', { status: 429 });
    };
    const r429 = await itemSnapshotHandler({
      request: makeReq('/api/ebay/item-snapshot?listing_id=336816297681'),
      env
    });
    assert.equal(r429.status, 429);

    globalThis.fetch = async (url) => {
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-tok', expires_in: 7200 }), { status: 200 });
      }
      const err = new Error('The operation timed out');
      err.name = 'TimeoutError';
      throw err;
    };
    const r504 = await itemSnapshotHandler({
      request: makeReq('/api/ebay/item-snapshot?listing_id=336816297681'),
      env
    });
    assert.equal(r504.status, 504);
  });

  it('GET /api/ebay/taxonomy/suggest caches with ebay_tax_suggest:v1 prefix and serves KV hits', async () => {
    const kv = createMockKV();
    const env = makeEnv(kv, 'taxsug01');
    let upstreamCount = 0;

    globalThis.fetch = async (url) => {
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-tax', expires_in: 7200 }), { status: 200 });
      }
      upstreamCount++;
      return new Response(JSON.stringify({
        categorySuggestions: [
          {
            category: { categoryId: '27272', categoryName: 'Helmets' },
            categoryTreeNodeLevel: 4,
            categoryTreeNodeAncestors: [
              { categoryName: 'Sports Mem, Cards & Fan Shop', categoryTreeNodeLevel: 1 },
              { categoryName: 'Autographs-Original', categoryTreeNodeLevel: 2 },
              { categoryName: 'Football-NFL', categoryTreeNodeLevel: 3 }
            ]
          }
        ]
      }), { status: 200 });
    };

    const res1 = await taxonomySuggestHandler({
      request: makeReq('/api/ebay/taxonomy/suggest?q=Signed%20Mini%20%20Helmet'),
      env
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.cached, false);
    assert.equal(body1.suggestions[0].categoryId, '27272');
    assert.ok(kv._store.has('ebay_tax_suggest:v1:signed mini helmet'));
    assert.equal(kv._store.get('ebay_tax_suggest:v1:signed mini helmet').expirationTtl, 86400);

    // Second request hits KV with zero additional upstream taxonomy calls
    const res2 = await taxonomySuggestHandler({
      request: makeReq('/api/ebay/taxonomy/suggest?q=signed%20mini%20helmet'),
      env
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.cached, true);
    assert.equal(upstreamCount, 1);
  });

  it('GET /api/ebay/taxonomy/aspects separates required vs recommended and fails open on KV errors (Guardrail #4)', async () => {
    const brokenKv = createMockKV({ throwOnGet: true, throwOnPut: true });
    const env = makeEnv(brokenKv, 'taxasp01');

    globalThis.fetch = async (url) => {
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-asp', expires_in: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        aspects: [
          {
            localizedAspectName: 'Player',
            aspectConstraint: { aspectRequired: true, aspectUsage: 'RECOMMENDED', aspectMode: 'FREE_TEXT' },
            aspectValues: []
          },
          {
            localizedAspectName: 'Original/Reproduction',
            aspectConstraint: { aspectRequired: true, aspectUsage: 'RECOMMENDED', aspectMode: 'SELECTION_ONLY' },
            aspectValues: [{ localizedValue: 'Original' }, { localizedValue: 'Reprint' }]
          },
          {
            localizedAspectName: 'Team',
            aspectConstraint: { aspectRequired: false, aspectUsage: 'RECOMMENDED', aspectMode: 'FREE_TEXT' },
            aspectValues: [{ localizedValue: 'Chicago Bears' }]
          }
        ]
      }), { status: 200 });
    };

    const res = await taxonomyAspectsHandler({
      request: makeReq('/api/ebay/taxonomy/aspects?category_id=27272'),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.category_id, '27272');
    assert.equal(body.required.length, 2);
    assert.equal(body.recommended.length, 1);
    assert.equal(body.required[1].values[0], 'Original');
  });

  it('GET /api/ebay/account-policies normalizes seller fulfillment & return policies and handles non-opted-in accounts', async () => {
    const kv = createMockKV();
    const env = makeEnv(kv, 'pol01');

    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('fulfillment_policy')) {
        return new Response(JSON.stringify({
          fulfillmentPolicies: [{
            fulfillmentPolicyId: 'fp-1',
            name: '1-Day Ground Advantage',
            handlingTime: { value: 1 },
            categoryTypes: [{ default: true }],
            shippingOptions: [{
              optionType: 'DOMESTIC',
              costType: 'FLAT_RATE',
              shippingServices: [{ shippingServiceCode: 'USPSGroundAdvantage', shippingCost: { value: '14.50' } }]
            }]
          }]
        }), { status: 200 });
      }
      if (s.includes('return_policy')) {
        return new Response(JSON.stringify({
          returnPolicies: [{
            returnPolicyId: 'rp-1',
            name: '30-Day Buyer Pays',
            returnsAccepted: true,
            returnPeriod: { value: 30 },
            returnShippingCostPayer: 'BUYER',
            categoryTypes: [{ default: true }]
          }]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        paymentPolicies: [{ paymentPolicyId: 'pp-1', name: 'Immediate Pay', immediatePay: true }]
      }), { status: 200 });
    };

    const res = await accountPoliciesHandler({ request: makeReq('/api/ebay/account-policies'), env });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.opted_in, true);
    assert.equal(body.fulfillment_policies.length, 1);
    assert.match(body.recommended_shipping_policy, /1 business day/);
    assert.match(body.recommended_shipping_policy, /\$14\.50/);
    assert.match(body.recommended_return_policy, /30-Day Returns/);

    // Graceful non-opted-in handling (status 400 Business Policies not eligible)
    globalThis.fetch = async () => new Response(JSON.stringify({ errors: [{ errorId: 20403, message: 'User is not opted in' }] }), { status: 400 });
    const resNonOpt = await accountPoliciesHandler({ request: makeReq('/api/ebay/account-policies?force=1'), env });
    assert.equal(resNonOpt.status, 200);
    const bodyNonOpt = await resNonOpt.json();
    assert.equal(bodyNonOpt.opted_in, false);
  });

  it('Pure frontend helpers prioritize ebay_listing_id, map Taxonomy aspects, and build non-destructive diffs', () => {
    assert.equal(
      resolveLiveEbayListingId({ ebay_listing_id: '336816297681', notes: 'Other 111222333444' }, '999888777666'),
      '336816297681'
    );
    assert.equal(
      resolveLiveEbayListingId({ notes: 'https://www.ebay.com/itm/123456789012?hash=abc' }, ''),
      '123456789012'
    );

    const updatedSpecs = upsertSpecLine('Equipment Model: Riddell Speed\nTeam: Bears', 'Team', 'Chicago Bears');
    assert.match(updatedSpecs, /^Equipment Model: Riddell Speed/m);
    assert.match(updatedSpecs, /^Team: Chicago Bears$/m);

    const merged = mergeAspectsIntoSpecs('Team: Chicago Bears', [
      { name: 'Sport', value: 'Football' },
      { name: 'Team', value: 'Chicago Bears' }
    ]);
    assert.equal(merged.split('\n').length, 2);

    const mapping = mapOutpostItemToTaxonomyAspects(
      [{ name: 'Player', required: true }, { name: 'Team', required: true }, { name: 'Grade', required: true }],
      [{ name: 'Brand', required: false }, { name: 'Size', required: false }],
      {
        athlete: 'Brian Urlacher',
        teamOrBand: 'Chicago Bears',
        brand: 'Nike',
        isCustomJersey: true,
        isWearable: false,
        size: 'XL',
        specs: ''
      }
    );
    assert.equal(mapping.mappedRequired[0].mappedValue, 'Brian Urlacher');
    assert.equal(mapping.missingRequired.length, 1);
    assert.equal(mapping.missingRequired[0].name, 'Grade');
    assert.equal(mapping.mappedRecommended.find(a => a.name === 'Brand').mappedValue, 'Unbranded');
    assert.equal(mapping.mappedRecommended.find(a => a.name === 'Size').mappedValue, '');

    const diff = buildLiveEbayDiffFields({
      source: 'trading',
      legacyItemId: '336816297681',
      title: 'Live Title',
      price: 149.99,
      categoryId: '27272',
      localizedAspects: [{ name: 'Player', value: 'Walter Payton' }]
    }, { title: 'Draft Title', targetNet: '100.00' });
    assert.equal(diff.fields.title.changed, true);
    assert.equal(diff.fields.price.incoming, '149.99');
    assert.equal(diff.fields.aspects.incomingCount, 1);

    const comps = computeCompsSummary({
      query: 'Bears Mini Helmet',
      sold_count: 2,
      sold_comps: [{ title: 'Comp A', price: 110 }, { title: 'Comp B', price: 130 }],
      active_comps: [{ title: 'Act 1', price: 150 }],
      sold_avg: 120,
      median: 120
    });
    assert.equal(comps.soldAvg, 120);
    assert.equal(comps.minPrice, 110);
    assert.equal(comps.maxPrice, 130);

    // Guardrail #4: verify Phase 3 helpers exist cleanly on auctionApi
    assert.equal(typeof auctionApi.fetchEbayItemSnapshot, 'function');
    assert.equal(typeof auctionApi.fetchEbayTaxonomySuggest, 'function');
    assert.equal(typeof auctionApi.fetchEbayTaxonomyAspects, 'function');
    assert.equal(typeof auctionApi.fetchEbayAccountPolicies, 'function');
  });
});
