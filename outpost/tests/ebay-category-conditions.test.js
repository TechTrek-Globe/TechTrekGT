import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as categoryConditionsHandler } from '../functions/api/ebay/category-conditions.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_ENC_KEY = 'test-encryption-key-32-bytes-minimum-length!';
const USER_ID = 'usr-cat-cond-tester';

const POLICY_261328 = {
  itemConditionPolicies: [
    {
      categoryId: '261328',
      itemConditionRequired: true,
      itemConditions: [
        {
          conditionId: '2750',
          conditionDescription: 'Graded',
          usage: 'OPTIONAL',
          conditionHelpText: 'Graded by a professional grader',
          conditionDescriptors: [
            {
              conditionDescriptorId: '10001',
              conditionDescriptorName: 'Professional Grader',
              conditionDescriptorHelpText: 'The grading company that encapsulated the card',
              conditionDescriptorValues: [
                { conditionDescriptorValueId: '50001', conditionDescriptorValueName: 'PSA' },
                { conditionDescriptorValueId: '50002', conditionDescriptorValueName: 'BGS' },
                { conditionDescriptorValueId: '50003', conditionDescriptorValueName: 'SGC' }
              ],
              conditionDescriptorConstraint: { mode: 'SELECTION_ONLY', cardinality: 'SINGLE', usage: 'REQUIRED' }
            },
            {
              conditionDescriptorId: '10002',
              conditionDescriptorName: 'Grade',
              conditionDescriptorValues: [
                { conditionDescriptorValueId: '50011', conditionDescriptorValueName: '10', conditionDescriptorValueHelpText: 'Gem Mint' },
                { conditionDescriptorValueId: '50012', conditionDescriptorValueName: '9.5' },
                { conditionDescriptorValueId: '50013', conditionDescriptorValueName: '9' }
              ],
              conditionDescriptorConstraint: { mode: 'SELECTION_ONLY', cardinality: 'SINGLE', usage: 'REQUIRED' }
            },
            {
              conditionDescriptorId: '10003',
              conditionDescriptorName: 'Certification Number',
              conditionDescriptorConstraint: { mode: 'FREE_TEXT', cardinality: 'SINGLE', usage: 'OPTIONAL', maxLength: 12 }
            }
          ]
        },
        {
          conditionId: '4000',
          conditionDescription: 'Ungraded',
          usage: 'OPTIONAL',
          conditionDescriptors: [
            {
              conditionDescriptorId: '40001',
              conditionDescriptorName: 'Card Condition',
              conditionDescriptorValues: [
                { conditionDescriptorValueId: '400011', conditionDescriptorValueName: 'Near Mint or Better' },
                { conditionDescriptorValueId: '400012', conditionDescriptorValueName: 'Excellent' },
                { conditionDescriptorValueId: '400013', conditionDescriptorValueName: 'Very Good' },
                { conditionDescriptorValueId: '400014', conditionDescriptorValueName: 'Poor' }
              ],
              conditionDescriptorConstraint: { mode: 'SELECTION_ONLY', cardinality: 'SINGLE', usage: 'REQUIRED' }
            }
          ]
        },
        { conditionId: '3000', conditionDescription: 'Used', usage: 'OPTIONAL' },
        { conditionId: '1000', conditionDescription: 'New', usage: 'OPTIONAL' }
      ]
    }
  ]
};

const POLICY_213 = {
  itemConditionPolicies: [
    {
      categoryId: '213',
      itemConditionRequired: false,
      itemConditions: [
        { conditionId: '4000', conditionDescription: 'Very Good', usage: 'OPTIONAL' },
        { conditionId: '3000', conditionDescription: 'Used', usage: 'OPTIONAL' }
      ]
    }
  ]
};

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
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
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
    },
    async delete(key) {
      if (options.throwOnDelete) throw new Error('Simulated KV delete outage');
      store.delete(key);
    }
  };
}

function createMockEdgeCache() {
  const store = new Map();
  const deleted = [];
  return {
    _store: store,
    _deleted: deleted,
    async match(request) {
      const key = typeof request === 'string' ? request : request.url;
      const entry = store.get(key);
      if (!entry) return undefined;
      return new Response(entry.body, { status: 200, headers: entry.headers });
    },
    async put(request, response) {
      const key = typeof request === 'string' ? request : request.url;
      const body = await response.clone().text();
      const headers = {};
      response.headers.forEach((value, name) => { headers[name] = value; });
      store.set(key, { body, headers, cacheControl: response.headers.get('cache-control') });
    },
    async delete(request) {
      const key = typeof request === 'string' ? request : request.url;
      deleted.push(key);
      store.delete(key);
    }
  };
}
describe('GET /api/ebay/category-conditions (Sell Metadata get_item_condition_policies)', () => {
  let mockDb;
  let authToken;
  let originalFetch;
  let originalCaches;
  let suffixCounter = 0;

  beforeEach(async () => {
    suffixCounter++;
    originalFetch = globalThis.fetch;
    originalCaches = globalThis.caches;
    mockDb = createMockD1();
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, token_version)
      VALUES (?, ?, 'hash', 'Cond Tester', 'Active', 1, 1)
    `).run(USER_ID, 'catcond@techtrek.test');

    const encAccess = await encryptToken('user-oauth-access-token', TEST_ENC_KEY);
    const encRefresh = await encryptToken('user-oauth-refresh-token', TEST_ENC_KEY);
    const futureAccess = new Date(Date.now() + 3600 * 1000).toISOString();
    const futureRefresh = new Date(Date.now() + 86400 * 30 * 1000).toISOString();
    mockDb._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (user_id, ebay_user_id, scopes, access_token, refresh_token, access_token_exp, refresh_token_exp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(USER_ID, 'seller_cond_1', 'https://api.ebay.com/oauth/api_scope', encAccess, encRefresh, futureAccess, futureRefresh);

    authToken = await createToken({ userId: USER_ID, email: 'catcond@techtrek.test', tv: 1 }, TEST_JWT_SECRET);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) {
      delete globalThis.caches;
    } else {
      globalThis.caches = originalCaches;
    }
  });

  function makeEnv(kv = createMockKV()) {
    const suffix = String(suffixCounter).padStart(5, '0');
    return {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
      EBAY_CLIENT_ID: `test-client-id-cond-${suffix}`,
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

  function stubMetadataFetch(options = {}) {
    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      calls.push({ url: u, method, headers: init.headers || {} });
      if (u.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-token-cond', expires_in: 7200 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (typeof options.onMetadata === 'function') {
        const handled = await options.onMetadata(u, init);
        if (handled) return handled;
      }
      return new Response(JSON.stringify(options.policy || POLICY_261328), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    return {
      calls,
      metadataCalls: () => calls.filter(c => c.url.includes('/sell/metadata/v1/')),
      restore: () => { globalThis.fetch = original; }
    };
  }
  it('rejects unauthenticated requests with 401 without calling eBay', async () => {
    const stub = stubMetadataFetch();
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328', ''),
        env: makeEnv()
      });
      assert.equal(res.status, 401);
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
    }
  });

  it('rejects missing, non-numeric, and overlong category_id with 400', async () => {
    const stub = stubMetadataFetch();
    try {
      const env = makeEnv();
      const r1 = await categoryConditionsHandler({ request: makeReq('/api/ebay/category-conditions'), env });
      const r2 = await categoryConditionsHandler({ request: makeReq('/api/ebay/category-conditions?category_id=abc'), env });
      const r3 = await categoryConditionsHandler({ request: makeReq('/api/ebay/category-conditions?category_id=1234567890123456'), env });
      assert.equal(r1.status, 400);
      assert.equal(r2.status, 400);
      assert.equal(r3.status, 400);
      const body = await r1.json();
      assert.match(body.error, /Valid numeric category_id/);
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
    }
  });

  it('encodes the Metadata filter, uses the application token, and never calls Trading', async () => {
    const stub = stubMetadataFetch({ policy: POLICY_213 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=213'),
        env: makeEnv()
      });
      assert.equal(res.status, 200);
      const metaCalls = stub.metadataCalls();
      assert.equal(metaCalls.length, 1);
      const url = metaCalls[0].url;
      assert.equal(
        url,
        'https://api.ebay.com/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies?filter=categoryIds%3A%7B213%7D'
      );
      assert.equal(metaCalls[0].headers.Authorization, 'Bearer app-token-cond');
      assert.equal(stub.calls.some(c => c.url.includes('ws/api.dll')), false);
    } finally {
      stub.restore();
    }
  });

  it('normalizes condition options and surfaces requires_descriptors for 2750', async () => {
    const stub = stubMetadataFetch({ policy: POLICY_261328 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv()
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.category_id, '261328');
      assert.equal(body.item_condition_required, true);
      assert.equal(body.condition_options.length, 4);
      assert.equal(body.condition_options[0].condition_id, '2750');
      assert.equal(body.condition_options[0].inventory_condition, 'LIKE_NEW');
      assert.equal(body.condition_options[0].condition_description, 'Graded');
      assert.equal(body.condition_options[0].help_text, 'Graded by a professional grader');
      assert.equal(body.condition_options[0].requires_descriptors, true);
      assert.equal(body.condition_options[1].requires_descriptors, true);
      assert.deepEqual(body.allowed_inventory_conditions, ['LIKE_NEW', 'USED_VERY_GOOD', 'USED_GOOD', 'NEW']);
      assert.equal(body.schema_version, 2);

      const gradedDescriptors = body.condition_options[0].condition_descriptors;
      assert.equal(gradedDescriptors.length, 3);
      assert.deepEqual(gradedDescriptors[0], {
        condition_descriptor_id: '10001',
        condition_descriptor_name: 'Professional Grader',
        required: true,
        mode: 'SELECTION_ONLY',
        cardinality: 'SINGLE',
        help_text: 'The grading company that encapsulated the card',
        max_length: 0,
        values: [
          { id: '50001', content: 'PSA', help_text: '' },
          { id: '50002', content: 'BGS', help_text: '' },
          { id: '50003', content: 'SGC', help_text: '' }
        ]
      });
      assert.equal(gradedDescriptors[1].condition_descriptor_id, '10002');
      assert.equal(gradedDescriptors[1].condition_descriptor_name, 'Grade');
      assert.equal(gradedDescriptors[1].required, true);
      assert.deepEqual(gradedDescriptors[1].values[0], { id: '50011', content: '10', help_text: 'Gem Mint' });
      assert.deepEqual(gradedDescriptors[2], {
        condition_descriptor_id: '10003',
        condition_descriptor_name: 'Certification Number',
        required: false,
        mode: 'FREE_TEXT',
        cardinality: 'SINGLE',
        help_text: '',
        max_length: 12,
        values: []
      });

      const ungradedDescriptors = body.condition_options[1].condition_descriptors;
      assert.equal(ungradedDescriptors.length, 1);
      assert.equal(ungradedDescriptors[0].condition_descriptor_name, 'Card Condition');
      assert.equal(ungradedDescriptors[0].required, true);
      assert.equal(ungradedDescriptors[0].mode, 'SELECTION_ONLY');
      assert.equal(ungradedDescriptors[0].values.length, 4);
      assert.equal(ungradedDescriptors[0].values[0].content, 'Near Mint or Better');
      assert.deepEqual(body.condition_options[2].condition_descriptors, []);
      assert.deepEqual(body.condition_options[3].condition_descriptors, []);
      assert.equal(body.requires_descriptors, true);
      assert.equal(body.fallback, false);
    } finally {
      stub.restore();
    }
  });
  it('accepts snake_case Metadata fixtures', async () => {
    const stub = stubMetadataFetch({
      policy: {
        item_condition_policies: [
          {
            category_id: '213',
            item_condition_required: false,
            condition_options: [{ condition_id: '3000', condition_description: 'Used' }]
          }
        ]
      }
    });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=213'),
        env: makeEnv()
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.category_id, '213');
      assert.deepEqual(body.allowed_inventory_conditions, ['USED_GOOD']);
      assert.equal(body.fallback, false);
    } finally {
      stub.restore();
    }
  });

  it('marks 204 as policy_not_required and caches it for the full 7-day TTL in both layers', async () => {
    const kv = createMockKV();
    const edge = createMockEdgeCache();
    globalThis.caches = { default: edge };
    const stub = stubMetadataFetch({
      onMetadata: () => new Response(null, { status: 204 })
    });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=27261'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.fallback, true);
      assert.equal(body.policy_not_required, true);
      assert.equal(body.item_condition_required, false);
      assert.deepEqual(body.condition_options, []);
      assert.deepEqual(body.allowed_inventory_conditions, []);

      const kvEntry = kv._store.get('ebay_cat_conditions:v2:27261');
      assert.ok(kvEntry, 'KV mirror must be written');
      assert.equal(kvEntry.expirationTtl, 604800);
      assert.equal(JSON.parse(kvEntry.value).schema_version, 2);
      const edgeEntry = edge._store.get('https://outpost.internal/api/ebay/category-conditions?category_id=27261&schema=v2');
      assert.ok(edgeEntry, 'Edge cache entry must be written');
      assert.match(edgeEntry.cacheControl, /max-age=604800/);
    } finally {
      stub.restore();
    }
  });

  it('marks a 200 with zero itemConditions and itemConditionRequired false as policy_not_required', async () => {
    const kv = createMockKV();
    const stub = stubMetadataFetch({
      policy: {
        itemConditionPolicies: [
          { categoryId: '27269', itemConditionRequired: false, itemConditions: [] }
        ]
      }
    });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=27269'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.fallback, true);
      assert.equal(body.policy_not_required, true);
      assert.equal(body.item_condition_required, false);
      assert.deepEqual(body.condition_options, []);
      const kvEntry = kv._store.get('ebay_cat_conditions:v2:27269');
      assert.equal(kvEntry.expirationTtl, 604800);
    } finally {
      stub.restore();
    }
  });

  it('treats 404 and error 46003 as empty fallback policies and keeps the 300s transient TTL', async () => {
    let mode = 'notfound';
    const kv = createMockKV();
    const stub = stubMetadataFetch({
      onMetadata: () => (mode === 'notfound'
        ? new Response(JSON.stringify({ errors: [{ message: 'Not found' }] }), { status: 404 })
        : new Response(JSON.stringify({ errors: [{ errorId: 46003, message: 'No condition policy for category' }] }), { status: 400 }))
    });
    try {
      const env = makeEnv(kv);
      const r1 = await categoryConditionsHandler({ request: makeReq('/api/ebay/category-conditions?category_id=213'), env });
      assert.equal(r1.status, 200);
      const body1 = await r1.json();
      assert.equal(body1.fallback, true);
      assert.equal(body1.policy_not_required, false);
      assert.equal(kv._store.get('ebay_cat_conditions:v2:213').expirationTtl, 300);
      mode = '46003';
      const r2 = await categoryConditionsHandler({ request: makeReq('/api/ebay/category-conditions?category_id=214'), env });
      assert.equal(r2.status, 200);
      const body2 = await r2.json();
      assert.equal(body2.fallback, true);
      assert.equal(body2.policy_not_required, false);
    } finally {
      stub.restore();
    }
  });

  it('keeps policy_not_required false and 300s TTL for unexpected upstream errors', async () => {
    const kv = createMockKV();
    const stub = stubMetadataFetch({
      onMetadata: () => new Response(JSON.stringify({ errors: [{ message: 'Internal error' }] }), { status: 500 })
    });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=27261'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.fallback, true);
      assert.equal(body.policy_not_required, false);
      assert.equal(kv._store.get('ebay_cat_conditions:v2:27261').expirationTtl, 300);
    } finally {
      stub.restore();
    }
  });

  it('returns 504 on timeout and 429 on rate limit', async () => {
    const timeoutStub = stubMetadataFetch({
      onMetadata: () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError', isTimeout: true, statusCode: 504 }); }
    });
    try {
      const r1 = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=213'),
        env: makeEnv()
      });
      assert.equal(r1.status, 504);
    } finally {
      timeoutStub.restore();
    }

    const rateStub = stubMetadataFetch({
      onMetadata: () => new Response(JSON.stringify({ errors: [{ message: 'Rate limit exceeded' }] }), { status: 429 })
    });
    try {
      const r2 = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=213'),
        env: makeEnv()
      });
      assert.equal(r2.status, 429);
      const body = await r2.json();
      assert.match(body.error, /rate limit/i);
    } finally {
      rateStub.restore();
    }
  });
  it('serves cache hits from caches.default without calling eBay', async () => {
    const kv = createMockKV();
    const edge = createMockEdgeCache();
    globalThis.caches = { default: edge };
    edge._store.set('https://outpost.internal/api/ebay/category-conditions?category_id=261328&schema=v2', {
      body: JSON.stringify({
        success: true,
        schema_version: 2,
        category_id: '261328',
        condition_options: [{ condition_id: '3000', condition_description: 'Used', inventory_condition: 'USED_GOOD' }],
        allowed_inventory_conditions: ['USED_GOOD'],
        requires_descriptors: false,
        fallback: false
      }),
      headers: { 'content-type': 'application/json' }
    });
    const stub = stubMetadataFetch();
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.cached, true);
      assert.equal(body.cache_layer, 'cache_api');
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
    }
  });

  it('serves cache hits from the RATE_LIMIT_KV mirror without calling eBay', async () => {
    const kv = createMockKV();
    await kv.put('ebay_cat_conditions:v2:261328', JSON.stringify({
      success: true,
      schema_version: 2,
      category_id: '261328',
      condition_options: [{ condition_id: '3000', condition_description: 'Used', inventory_condition: 'USED_GOOD' }],
      allowed_inventory_conditions: ['USED_GOOD'],
      requires_descriptors: false,
      fallback: false
    }), { expirationTtl: 604800 });
    const stub = stubMetadataFetch();
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.cached, true);
      assert.equal(body.cache_layer, 'kv');
      assert.equal(stub.calls.length, 0);
    } finally {
      stub.restore();
    }
  });

  it('force=1 clears both cache layers and refetches with a 7-day TTL', async () => {
    const kv = createMockKV();
    const edge = createMockEdgeCache();
    globalThis.caches = { default: edge };
    const edgeKey = 'https://outpost.internal/api/ebay/category-conditions?category_id=261328&schema=v2';
    const staleBody = JSON.stringify({
      success: true,
      schema_version: 2,
      category_id: '261328',
      condition_options: [{ condition_id: '3000', condition_description: 'Stale', inventory_condition: 'USED_GOOD' }],
      allowed_inventory_conditions: ['USED_GOOD'],
      requires_descriptors: false,
      fallback: false
    });
    edge._store.set(edgeKey, { body: staleBody, headers: { 'content-type': 'application/json' } });
    await kv.put('ebay_cat_conditions:v2:261328', staleBody, { expirationTtl: 604800 });

    const stub = stubMetadataFetch({ policy: POLICY_261328 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328&force=1'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.cached, false);
      assert.equal(body.cache_layer, 'upstream');
      assert.equal(body.allowed_inventory_conditions.length, 4);
      assert.equal(body.schema_version, 2);
      assert.equal(stub.metadataCalls().length, 1);
      assert.deepEqual(edge._deleted, [edgeKey]);

      const kvEntry = kv._store.get('ebay_cat_conditions:v2:261328');
      assert.equal(kvEntry.expirationTtl, 604800);
      assert.equal(JSON.parse(kvEntry.value).condition_options.length, 4);
      const edgeEntry = edge._store.get(edgeKey);
      assert.ok(edgeEntry);
      assert.match(edgeEntry.cacheControl, /max-age=604800/);
      assert.equal(JSON.parse(edgeEntry.body).condition_options.length, 4);
    } finally {
      stub.restore();
    }
  });

  it('fails open when KV reads and writes throw', async () => {
    const brokenKv = createMockKV({ throwOnGet: true, throwOnPut: true, throwOnDelete: true });
    const stub = stubMetadataFetch({ policy: POLICY_261328 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328&force=1'),
        env: makeEnv(brokenKv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.category_id, '261328');
      assert.equal(body.condition_options.length, 4);
    } finally {
      stub.restore();
    }
  });

  it('never serves stale v1 cache entries and writes v2 keys instead', async () => {
    const kv = createMockKV();
    const edge = createMockEdgeCache();
    globalThis.caches = { default: edge };
    const legacyV1Body = JSON.stringify({
      success: true,
      category_id: '261328',
      condition_options: [{ condition_id: '2750', condition_description: 'Graded', inventory_condition: 'LIKE_NEW' }],
      allowed_inventory_conditions: ['LIKE_NEW'],
      requires_descriptors: true,
      fallback: false
    });
    await kv.put('ebay_cat_conditions:v1:261328', legacyV1Body, { expirationTtl: 604800 });
    edge._store.set('https://outpost.internal/api/ebay/category-conditions?category_id=261328', {
      body: legacyV1Body,
      headers: { 'content-type': 'application/json' }
    });
    const stub = stubMetadataFetch({ policy: POLICY_261328 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.cached, false);
      assert.equal(body.cache_layer, 'upstream');
      assert.equal(body.schema_version, 2);
      assert.equal(stub.metadataCalls().length, 1);
      const v2Entry = kv._store.get('ebay_cat_conditions:v2:261328');
      assert.ok(v2Entry, 'v2 KV entry must be written');
      assert.equal(JSON.parse(v2Entry.value).condition_options[0].condition_descriptors.length, 3);
      assert.ok(edge._store.get('https://outpost.internal/api/ebay/category-conditions?category_id=261328&schema=v2'));
    } finally {
      stub.restore();
    }
  });

  it('requires schema_version 2 on both cache-hit layers', async () => {
    const kv = createMockKV();
    const edge = createMockEdgeCache();
    globalThis.caches = { default: edge };
    const legacyBody = JSON.stringify({
      success: true,
      category_id: '261328',
      condition_options: [{ condition_id: '3000', condition_description: 'Legacy', inventory_condition: 'USED_GOOD' }],
      allowed_inventory_conditions: ['USED_GOOD'],
      requires_descriptors: false,
      fallback: false
    });
    edge._store.set('https://outpost.internal/api/ebay/category-conditions?category_id=261328&schema=v2', {
      body: legacyBody,
      headers: { 'content-type': 'application/json' }
    });
    await kv.put('ebay_cat_conditions:v2:261328', legacyBody, { expirationTtl: 604800 });
    const stub = stubMetadataFetch({ policy: POLICY_261328 });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv(kv)
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.cached, false);
      assert.equal(body.schema_version, 2);
      assert.equal(stub.metadataCalls().length, 1);
      assert.equal(body.condition_options[0].condition_descriptors.length, 3);
    } finally {
      stub.restore();
    }
  });

  it('normalizes snake_case descriptors and defaults mode, cardinality, and required flags', async () => {
    const stub = stubMetadataFetch({
      policy: {
        itemConditionPolicies: [
          {
            category_id: '261328',
            item_condition_required: true,
            condition_options: [
              {
                condition_id: '2750',
                condition_description: 'Graded',
                condition_descriptors: [
                  {
                    condition_descriptor_id: '10001',
                    condition_descriptor_name: 'Professional Grader',
                    condition_descriptor_values: [
                      { condition_descriptor_value_id: '50001', condition_descriptor_value_content: 'PSA' }
                    ]
                  },
                  {
                    condition_descriptor_id: '10003',
                    condition_descriptor_name: 'Certification Number',
                    condition_descriptor_constraint: { mode: 'FREE_TEXT', maxLength: 999 }
                  },
                  { condition_descriptor_name: 'Descriptor Without Id' }
                ]
              }
            ]
          }
        ]
      }
    });
    try {
      const res = await categoryConditionsHandler({
        request: makeReq('/api/ebay/category-conditions?category_id=261328'),
        env: makeEnv()
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      const defs = body.condition_options[0].condition_descriptors;
      assert.equal(defs.length, 2);
      assert.deepEqual(defs[0], {
        condition_descriptor_id: '10001',
        condition_descriptor_name: 'Professional Grader',
        required: true,
        mode: 'SELECTION_ONLY',
        cardinality: 'SINGLE',
        help_text: '',
        max_length: 0,
        values: [{ id: '50001', content: 'PSA', help_text: '' }]
      });
      assert.equal(defs[1].condition_descriptor_id, '10003');
      assert.equal(defs[1].mode, 'FREE_TEXT');
      assert.equal(defs[1].required, false);
      assert.equal(defs[1].max_length, 200);
      assert.deepEqual(defs[1].values, []);
    } finally {
      stub.restore();
    }
  });

  it('keeps zero Trading API tokens in the handler and tokenHelper', () => {
    const handlerSource = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/category-conditions.js'), 'utf8');
    const helperSource = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/tokenHelper.js'), 'utf8');
    assert.equal(handlerSource.includes('ws/api.dll'), false);
    assert.equal(helperSource.includes('ws/api.dll'), false);
    assert.equal(handlerSource.includes('X-EBAY-API'), false);
    assert.ok(handlerSource.includes('fetchEbayItemConditionPolicies'));
    assert.ok(helperSource.includes('/sell/metadata/v1/marketplace/EBAY_US/get_item_condition_policies?filter='));
  });
});

