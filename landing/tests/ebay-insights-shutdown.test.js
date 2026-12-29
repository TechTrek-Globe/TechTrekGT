import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../src/gateway/auth.js';
import {
  onRequestGet as ebayCompsGet,
  onRequestPost as ebayCompsPost,
  isEbaySandbox,
  getEbayEndpoints,
  getCachedEbayToken
} from '../src/gateway/ebay.js';
import {
  onRequestGetStart as ebayOAuthStart,
  onRequestGetCallback as ebayOAuthCallback
} from '../src/gateway/ebayOAuth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ebaySrc = fs.readFileSync(path.join(__dirname, '../src/gateway/ebay.js'), 'utf8');
const oauthSrc = fs.readFileSync(path.join(__dirname, '../src/gateway/ebayOAuth.js'), 'utf8');

const TEST_JWT_SECRET = 'test-landing-jwt-secret-32-bytes-minimum';
const TEST_ENC_KEY = 'test-landing-enc-key-32-bytes-minimum!!';
const USER_ID = 'usr-landing-t1';

const EXPECTED_EBAY_ACG_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.finances',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.analytics.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.marketing',
  'https://api.ebay.com/oauth/api_scope/sell.offer',
  'https://api.ebay.com/oauth/api_scope/commerce.shipping',
  'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription',
  'https://api.ebay.com/oauth/api_scope/sell.listing',
  'https://api.ebay.com/oauth/api_scope/sell.return',
  'https://api.ebay.com/oauth/api_scope/sell.cancellation',
  'https://api.ebay.com/oauth/api_scope/sell.inquiry',
  'https://api.ebay.com/oauth/api_scope/sell.payment.dispute',
  'https://api.ebay.com/oauth/api_scope/commerce.catalog.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.mapping'
];

function createMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const puts = [];
  const deletes = [];
  return {
    store,
    puts,
    deletes,
    async get(key, opts) {
      const val = store.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, value, opts) {
      puts.push({ key, value, opts });
      store.set(key, value);
    },
    async delete(key) {
      deletes.push(key);
      store.delete(key);
    }
  };
}

function createRecordingDB() {
  const runs = [];
  return {
    runs,
    prepare(sql) {
      let params = [];
      return {
        bind(...args) {
          params = args;
          return this;
        },
        async run() {
          runs.push({ sql, params });
          return { success: true, meta: { changes: 1 } };
        },
        async first() {
          return null;
        }
      };
    }
  };
}

describe('Tranche 1: /api/ebay/comps fail-closed shutdown', () => {
  test('GET and POST return 401 when unauthenticated with zero fetch calls', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected outbound fetch');
    };
    try {
      const env = { JWT_SECRET: TEST_JWT_SECRET };
      const getRes = await ebayCompsGet({
        request: new Request('https://techtrekgt.com/api/ebay/comps?query=test'),
        env
      });
      const postRes = await ebayCompsPost({
        request: new Request('https://techtrekgt.com/api/ebay/comps', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'test' })
        }),
        env
      });
      assert.equal(getRes.status, 401);
      assert.equal(postRes.status, 401);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('GET and POST return 410 Gone with COMPS_ENDPOINT_RETIRED, zero fetch/KV/D1 calls, and structured warning log', async () => {
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    let fetchCalls = 0;
    const warnings = [];
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected outbound fetch');
    };
    console.warn = (msg) => warnings.push(String(msg));

    try {
      const token = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
      const kv = {
        async get() { throw new Error('KV must not be read'); },
        async put() { throw new Error('KV must not be written'); }
      };
      const db = {
        prepare() { throw new Error('D1 must not be touched'); }
      };
      const env = { JWT_SECRET: TEST_JWT_SECRET, GATEWAY_KV: kv, DB: db };
      const headers = { Cookie: `auth_token=${token}` };

      const getRes = await ebayCompsGet({
        request: new Request('https://techtrekgt.com/api/ebay/comps?query=secret-query', { headers }),
        env
      });
      const postRes = await ebayCompsPost({
        request: new Request('https://techtrekgt.com/api/ebay/comps', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'secret-query' })
        }),
        env
      });

      assert.equal(getRes.status, 410);
      assert.equal(postRes.status, 410);
      const getBody = await getRes.json();
      const postBody = await postRes.json();
      for (const body of [getBody, postBody]) {
        assert.equal(body.code, 'COMPS_ENDPOINT_RETIRED');
        assert.equal(body.marketplace_insights, 'blocked_unapproved_prod');
        assert.equal(body.scraping, 'disabled');
      }
      assert.equal(fetchCalls, 0);
      assert.equal(warnings.length, 2);
      for (const raw of warnings) {
        const parsed = JSON.parse(raw);
        assert.equal(parsed.component, 'ebayCompsGateway');
        assert.equal(parsed.route, '/api/ebay/comps');
        assert.equal(parsed.outcome, 'blocked');
        assert.equal(raw.includes('secret-query'), false);
      }
    } finally {
      globalThis.fetch = originalFetch;
      console.warn = originalWarn;
    }
  });
});

describe('Tranche 1: getEbayEndpoints and shared exports', () => {
  test('production endpoints omit insightsUrl and route identityUrl to apiz.ebay.com', () => {
    const ep = getEbayEndpoints({ EBAY_CLIENT_ID: 'ProdApp-PRD-12345' });
    assert.equal(ep.isSandbox, false);
    assert.equal('insightsUrl' in ep, false);
    assert.equal(ep.apizBase, 'https://apiz.ebay.com');
    assert.equal(ep.identityUrl, 'https://apiz.ebay.com/commerce/identity/v1/user/');
  });

  test('sandbox endpoints omit insightsUrl and route identityUrl to apiz.sandbox.ebay.com', () => {
    const byEnv = getEbayEndpoints({ EBAY_ENV: 'sandbox', EBAY_CLIENT_ID: 'AnyApp' });
    assert.equal(byEnv.isSandbox, true);
    assert.equal('insightsUrl' in byEnv, false);
    assert.equal(byEnv.apizBase, 'https://apiz.sandbox.ebay.com');
    assert.equal(byEnv.identityUrl, 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/');

    const byId = getEbayEndpoints({ EBAY_CLIENT_ID: 'JonKemp-TechTre-SBX-12345' });
    assert.equal(byId.isSandbox, true);
    assert.equal(byId.identityUrl, 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/');
  });

  test('shared exports remain callable functions', () => {
    assert.equal(typeof isEbaySandbox, 'function');
    assert.equal(typeof getEbayEndpoints, 'function');
    assert.equal(typeof getCachedEbayToken, 'function');
  });
});

describe('Tranche 1: OAuth start/callback hardening', () => {
  test('onRequestGetStart returns 500 when GATEWAY_KV is absent', async () => {
    const token = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const res = await ebayOAuthStart({
      request: new Request('https://techtrekgt.com/api/ebay/oauth/start', {
        headers: { Cookie: `auth_token=${token}` }
      }),
      env: {
        JWT_SECRET: TEST_JWT_SECRET,
        EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
        EBAY_RUNAME: 'Test_RuName'
      }
    });
    assert.equal(res.status, 500);
  });

  test('onRequestGetStart stores oauth_state_* with TTL 600 and requests exact 18 verified scopes', async () => {
    const token = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const kv = createMockKV();
    const res = await ebayOAuthStart({
      request: new Request('https://techtrekgt.com/api/ebay/oauth/start', {
        headers: { Cookie: `auth_token=${token}` }
      }),
      env: {
        JWT_SECRET: TEST_JWT_SECRET,
        EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
        EBAY_RUNAME: 'Test_RuName',
        GATEWAY_KV: kv
      }
    });
    assert.equal(res.status, 302);
    assert.equal(kv.puts.length, 1);
    assert.match(kv.puts[0].key, /^oauth_state_/);
    assert.equal(kv.puts[0].opts.expirationTtl, 600);
    assert.deepEqual(JSON.parse(kv.puts[0].value), {
      userId: USER_ID,
      requestedScopes: EXPECTED_EBAY_ACG_SCOPES.join(' ')
    });

    const location = new URL(res.headers.get('Location'));
    const scopes = (location.searchParams.get('scope') || '').trim().split(/\s+/).filter(Boolean);
    assert.equal(scopes.length, 18);
    assert.equal(new Set(scopes).size, 18);
    assert.deepEqual(scopes, EXPECTED_EBAY_ACG_SCOPES);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.fulfillment'), true);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.payment.dispute'), true);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.marketing'), true);
    assert.equal(scopes.some(s => s.endsWith('/sell.fulfillment.readonly')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.dispute')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.marketing.readonly')), false);
    assert.equal(scopes.some(s => s.includes('buy.marketplace.insights')), false);
    assert.equal(scopes.some(s => s.includes('sell.marketplace.insights.readonly')), false);
  });

  test('onRequestGetCallback with ?error=access_denied performs zero D1 writes and clears KV state', async () => {
    const kv = createMockKV({ oauth_state_abc123: JSON.stringify({ userId: USER_ID }) });
    const db = createRecordingDB();
    const res = await ebayOAuthCallback({
      request: new Request('https://techtrekgt.com/api/ebay/oauth/callback?error=access_denied&state=abc123'),
      env: {
        GATEWAY_KV: kv,
        DB: db,
        TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY
      }
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('Location') || '', /ebay=error&reason=access_denied/);
    assert.deepEqual(kv.deletes, ['oauth_state_abc123']);
    assert.equal(kv.store.has('oauth_state_abc123'), false);
    assert.equal(db.runs.length, 0);
  });

  test('sandbox callback routes identity lookup to apiz.sandbox.ebay.com and never apiz.ebay.com', async () => {
    const originalFetch = globalThis.fetch;
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({
          access_token: 'sbx-access-token',
          refresh_token: 'sbx-refresh-token',
          expires_in: 7200,
          refresh_token_expires_in: 47304000,
          scope: 'https://api.ebay.com/oauth/api_scope'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/') {
        return new Response(JSON.stringify({
          userId: 'sbx-user-id-1',
          username: 'sbx_seller'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    try {
      const kv = createMockKV({ oauth_state_sbx1: JSON.stringify({ userId: USER_ID }) });
      const db = createRecordingDB();
      const res = await ebayOAuthCallback({
        request: new Request('https://techtrekgt.com/api/ebay/oauth/callback?code=authcode&state=sbx1'),
        env: {
          EBAY_ENV: 'sandbox',
          EBAY_CLIENT_ID: 'App-SBX-123',
          EBAY_CLIENT_SECRET: 'sbx-secret',
          EBAY_RUNAME: 'Test_RuName',
          TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
          GATEWAY_KV: kv,
          DB: db
        }
      });
      assert.equal(res.status, 302);
      assert.match(res.headers.get('Location') || '', /ebay=connected/);
      assert.equal(calledUrls.includes('https://apiz.sandbox.ebay.com/commerce/identity/v1/user/'), true);
      assert.equal(calledUrls.some(u => u.includes('https://apiz.ebay.com')), false);
      assert.equal(db.runs.length, 1);
      assert.equal(db.runs[0].params[6], 'https://api.ebay.com/oauth/api_scope');
      assert.equal(db.runs[0].params[7], 'sbx-user-id-1');
      assert.equal(db.runs[0].params[8], 'sbx_seller');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('onRequestGetCallback persists KV requestedScopes when realistic eBay ACG token response omits scope', async () => {
    const originalFetch = globalThis.fetch;
    const originalInfo = console.info;
    const infos = [];
    console.info = (msg) => infos.push(String(msg));
    const requestedScopes = EXPECTED_EBAY_ACG_SCOPES.join(' ');

    try {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/identity/v1/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'v^1.1#i^1#access-token-sample',
            token_type: 'User Access Token',
            expires_in: 7200,
            refresh_token: 'v^1.1#i^1#refresh-token-sample',
            refresh_token_expires_in: 47304000
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ userId: 'u-1', username: 'seller1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };

      const kv = createMockKV({
        oauth_state_ms1: JSON.stringify({ userId: USER_ID, requestedScopes })
      });
      const db = createRecordingDB();
      const res = await ebayOAuthCallback({
        request: new Request('https://techtrekgt.com/api/ebay/oauth/callback?code=authcode-secret&state=ms1'),
        env: {
          EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
          EBAY_CLIENT_SECRET: 'prod-secret',
          EBAY_RUNAME: 'Test_RuName',
          TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
          GATEWAY_KV: kv,
          DB: db
        }
      });
      assert.equal(res.status, 302);
      assert.match(res.headers.get('Location') || '', /ebay=connected/);
      assert.equal(db.runs.length, 1);
      assert.equal(db.runs[0].params[6], requestedScopes);
      assert.equal(db.runs[0].params[6].split(/\s+/).length, 18);
      assert.equal(infos.length, 1);
      const parsed = JSON.parse(infos[0]);
      assert.equal(parsed.component, 'ebayOAuth');
      assert.equal(parsed.outcome, 'scope_resolved');
      assert.equal(parsed.scope_source, 'kv_state_requested');
      assert.equal(parsed.scope_count, 18);
      assert.equal(infos[0].includes('access-token-sample'), false);
      assert.equal(infos[0].includes('refresh-token-sample'), false);
      assert.equal(infos[0].includes('authcode-secret'), false);
      assert.equal(infos[0].includes('ms1'), false);
    } finally {
      globalThis.fetch = originalFetch;
      console.info = originalInfo;
    }
  });

  test('onRequestGetCallback prefers non-empty tokenData.scope over KV requestedScopes', async () => {
    const originalFetch = globalThis.fetch;
    const originalInfo = console.info;
    const infos = [];
    console.info = (msg) => infos.push(String(msg));
    const ebayReturnedScope = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

    try {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/identity/v1/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'tok-access',
            token_type: 'User Access Token',
            expires_in: 7200,
            refresh_token: 'tok-refresh',
            refresh_token_expires_in: 47304000,
            scope: `  ${ebayReturnedScope}  `
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ userId: 'u-2', username: 'seller2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };

      const kv = createMockKV({
        oauth_state_resp1: JSON.stringify({
          userId: USER_ID,
          requestedScopes: EXPECTED_EBAY_ACG_SCOPES.join(' ')
        })
      });
      const db = createRecordingDB();
      const res = await ebayOAuthCallback({
        request: new Request('https://techtrekgt.com/api/ebay/oauth/callback?code=authcode&state=resp1'),
        env: {
          EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
          EBAY_CLIENT_SECRET: 'prod-secret',
          EBAY_RUNAME: 'Test_RuName',
          TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
          GATEWAY_KV: kv,
          DB: db
        }
      });
      assert.equal(res.status, 302);
      assert.match(res.headers.get('Location') || '', /ebay=connected/);
      assert.equal(db.runs.length, 1);
      assert.equal(db.runs[0].params[6], ebayReturnedScope);
      assert.equal(infos.length, 1);
      const parsed = JSON.parse(infos[0]);
      assert.equal(parsed.scope_source, 'ebay_response');
      assert.equal(parsed.scope_count, 2);
    } finally {
      globalThis.fetch = originalFetch;
      console.info = originalInfo;
    }
  });

  test('onRequestGetStart stores both userId and requestedScopes in GATEWAY_KV with expirationTtl 600', async () => {
    const token = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const kv = createMockKV();
    const res = await ebayOAuthStart({
      request: new Request('https://techtrekgt.com/api/ebay/oauth/start', {
        headers: { Cookie: `auth_token=${token}` }
      }),
      env: {
        JWT_SECRET: TEST_JWT_SECRET,
        EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
        EBAY_RUNAME: 'Test_RuName',
        GATEWAY_KV: kv
      }
    });
    assert.equal(res.status, 302);
    assert.equal(kv.puts.length, 1);
    assert.equal(kv.puts[0].opts.expirationTtl, 600);
    const stored = JSON.parse(kv.puts[0].value);
    assert.equal(stored.userId, USER_ID);
    assert.equal(stored.requestedScopes, EXPECTED_EBAY_ACG_SCOPES.join(' '));
    const location = new URL(res.headers.get('Location'));
    assert.equal(location.searchParams.get('scope'), stored.requestedScopes);
  });

  test('onRequestGetCallback falls back to default EBAY_ACG_SCOPES when tokenData.scope and KV requestedScopes are absent', async () => {
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (msg) => warnings.push(String(msg));

    try {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/identity/v1/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'tok-access',
            token_type: 'User Access Token',
            expires_in: 7200,
            refresh_token: 'tok-refresh',
            refresh_token_expires_in: 47304000,
            scope: 12345
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ userId: 'u-3', username: 'seller3' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      };

      const kv = createMockKV({
        oauth_state_def1: JSON.stringify({ userId: USER_ID })
      });
      const db = createRecordingDB();
      const res = await ebayOAuthCallback({
        request: new Request('https://techtrekgt.com/api/ebay/oauth/callback?code=authcode&state=def1'),
        env: {
          EBAY_CLIENT_ID: 'ProdApp-PRD-12345',
          EBAY_CLIENT_SECRET: 'prod-secret',
          EBAY_RUNAME: 'Test_RuName',
          TOKEN_ENCRYPTION_KEY: TEST_ENC_KEY,
          GATEWAY_KV: kv,
          DB: db
        }
      });
      assert.equal(res.status, 302);
      assert.equal(db.runs.length, 1);
      assert.equal(db.runs[0].params[6], EXPECTED_EBAY_ACG_SCOPES.join(' '));
      assert.equal(warnings.length, 1);
      const parsed = JSON.parse(warnings[0]);
      assert.equal(parsed.scope_source, 'default_acg_scopes');
      assert.equal(parsed.scope_count, 18);
    } finally {
      globalThis.fetch = originalFetch;
      console.warn = originalWarn;
    }
  });
});

describe('Tranche 1: static guard scans', () => {
  test('src/gateway/ebay.js contains zero Marketplace Insights or HTML scraping references', () => {
    assert.equal(/marketplace_insights|buy\.marketplace\.insights|sch\/i\.html/i.test(ebaySrc), false);
    assert.equal(ebaySrc.includes('fetchEbaySoldHtmlScrape'), false);
    assert.equal(ebaySrc.includes('fetchEbaySoldComps'), false);
    assert.equal(ebaySrc.includes('relaxQuery'), false);
    assert.equal(ebaySrc.includes('insightsUrl'), false);
    assert.equal(ebaySrc.includes('AbortSignal.timeout(15000)'), true);
  });

  test('src/gateway/ebayOAuth.js requests exact 18 verified scopes, excludes forbidden variants, removes hardcoded apiz.ebay.com, and uses AbortSignal.timeout(15000)', () => {
    const block = oauthSrc.match(/const EBAY_ACG_SCOPES = \[([\s\S]*?)\]\.join\(' '\);/);
    assert.ok(block, 'EBAY_ACG_SCOPES array literal must exist');
    const scopes = (block[1].match(/'([^']+)'/g) || []).map(s => s.slice(1, -1));
    assert.equal(scopes.length, 18);
    assert.equal(new Set(scopes).size, 18);
    assert.deepEqual(scopes, EXPECTED_EBAY_ACG_SCOPES);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.fulfillment'), true);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.payment.dispute'), true);
    assert.equal(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.marketing'), true);
    assert.equal(scopes.some(s => s.endsWith('/sell.fulfillment.readonly')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.dispute')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.marketing.readonly')), false);
    assert.equal(scopes.some(s => s.includes('buy.marketplace.insights')), false);
    assert.equal(scopes.some(s => s.includes('sell.marketplace.insights.readonly')), false);
    assert.equal(oauthSrc.includes('https://apiz.ebay.com/commerce/identity/v1/user/'), false);
    const timeoutMatches = oauthSrc.match(/AbortSignal\.timeout\(15000\)/g) || [];
    assert.equal(timeoutMatches.length, 4);
  });
});
