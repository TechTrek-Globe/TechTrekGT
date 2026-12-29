import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  evaluateSandboxInsightsGate,
  assertSandboxInsightsUrl,
  probeSandboxMarketplaceInsights,
  searchSandboxMarketplaceInsights,
  EBAY_SANDBOX_API_ORIGIN,
  EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY
} from '../functions/utils/ebayInsightsGuard.js';
import {
  EBAY_SCOPE_SELL_FULFILLMENT,
  EBAY_SCOPE_SELL_MARKETING,
  EBAY_SCOPE_SELL_MARKETING_READONLY,
  EBAY_SCOPE_SELL_OFFER,
  EBAY_SCOPE_COMMERCE_SHIPPING,
  EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION,
  EBAY_SCOPE_SELL_LISTING,
  EBAY_SCOPE_SELL_RETURN,
  EBAY_SCOPE_SELL_CANCELLATION,
  EBAY_SCOPE_SELL_INQUIRY,
  EBAY_SCOPE_SELL_PAYMENT_DISPUTE,
  EBAY_SCOPE_COMMERCE_CATALOG_READONLY,
  EBAY_SCOPE_SELL_INVENTORY_MAPPING,
  EBAY_SCOPE_SELL_ANALYTICS_READONLY,
  hasSellFulfillmentReadScope,
  hasSellFulfillmentWriteScope,
  hasSellMarketingReadScope,
  hasSellMarketingWriteScope,
  hasSellOfferScope,
  hasCommerceShippingScope,
  hasCommerceNotificationSubscriptionScope,
  hasSellListingScope,
  hasSellReturnScope,
  hasSellCancellationScope,
  hasSellInquiryScope,
  hasSellPaymentDisputeScope,
  hasCommerceCatalogReadScope,
  hasSellInventoryMappingScope,
  evaluateEbayConnectionCapabilities
} from '../functions/utils/ebayScopes.js';
import { evaluatePricingGuidance } from '../functions/utils/pricingComps.js';
import { onRequestGet as getOauthStatus } from '../functions/api/ebay/oauth-status.js';
import { onRequestCapabilitiesGet } from '../functions/api/comps/pricing.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { checkMarketplaceInsightsRestriction } from '../scripts/lint-outpost.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(ROOT, 'auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-phase20-minimum-32-bytes-len';
const TEST_ENC_KEY = 'test-enc-key-phase20-32-bytes-length-ok!';
const USER_ID = 'usr-p20-test';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) {
          bound = args;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...bound) || null;
        },
        async all() {
          return { results: db.prepare(sql).all(...bound) || [] };
        },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

function createMockKv() {
  const store = new Map();
  return {
    _store: store,
    async get(key, opts) {
      const val = store.get(key);
      if (val == null) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
    }
  };
}

describe('Phase 2.0: Marketplace Insights Hard Block & Sandbox Flag', () => {
  it('blocks Production env even when flag is true and valid sandbox credentials are passed (0 fetch)', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Production must never invoke Marketplace Insights fetch');
    };
    try {
      const prodEnv = {
        EBAY_ENV: 'production',
        EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'true',
        EBAY_SANDBOX_CLIENT_ID: 'App-SBX-123456',
        EBAY_SANDBOX_CLIENT_SECRET: 'sbx-secret'
      };
      const gate = evaluateSandboxInsightsGate(prodEnv);
      assert.equal(gate.allowed, false);
      assert.equal(gate.reason, 'prod_env_blocked');

      const probe = await probeSandboxMarketplaceInsights(prodEnv);
      assert.equal(probe.capability, 'blocked_unapproved_prod');
      assert.equal(probe.subrequests, 0);
      assert.ok(probe.correlation_id);

      const search = await searchSandboxMarketplaceInsights(prodEnv, { query: 'bat' });
      assert.equal(search.ok, false);
      assert.equal(search.outcome, 'blocked');
      assert.equal(search.subrequests, 0);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('blocks missing EBAY_ENV (defaults to Production), flag off, missing creds, and non-SBX client IDs', () => {
    assert.deepEqual(evaluateSandboxInsightsGate({}), {
      allowed: false,
      reason: 'prod_env_blocked',
      apiBase: null
    });
    assert.deepEqual(evaluateSandboxInsightsGate({
      EBAY_ENV: 'sandbox',
      EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'false',
      EBAY_SANDBOX_CLIENT_ID: 'App-SBX-123',
      EBAY_SANDBOX_CLIENT_SECRET: 'sec'
    }), { allowed: false, reason: 'flag_off', apiBase: null });
    assert.deepEqual(evaluateSandboxInsightsGate({
      EBAY_ENV: 'sandbox',
      EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'true'
    }), { allowed: false, reason: 'missing_sandbox_creds', apiBase: null });
    assert.deepEqual(evaluateSandboxInsightsGate({
      EBAY_ENV: 'sandbox',
      EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'true',
      EBAY_SANDBOX_CLIENT_ID: 'App-PRD-999',
      EBAY_SANDBOX_CLIENT_SECRET: 'sec'
    }), { allowed: false, reason: 'non_sandbox_client_id', apiBase: null });
  });

  it('allows strictly https://api.sandbox.ebay.com with valid Sandbox creds + flag true and isolates KV key', async () => {
    const origFetch = globalThis.fetch;
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'sbx-tok', expires_in: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ itemSales: [{ title: 'Sandbox Bat' }], total: 1 }), { status: 200 });
    };
    const kv = createMockKv();
    try {
      const sbxEnv = {
        EBAY_ENV: 'sandbox',
        EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'true',
        EBAY_SANDBOX_CLIENT_ID: 'App-SBX-123456',
        EBAY_SANDBOX_CLIENT_SECRET: 'sbx-secret',
        RATE_LIMIT_KV: kv
      };
      const gate = evaluateSandboxInsightsGate(sbxEnv);
      assert.equal(gate.allowed, true);
      assert.equal(gate.apiBase, EBAY_SANDBOX_API_ORIGIN);

      const res = await searchSandboxMarketplaceInsights(sbxEnv, { query: 'bat', limit: 2 });
      assert.equal(res.ok, true);
      assert.equal(res.environment, 'sandbox');
      assert.equal(res.items.length, 1);
      assert.equal(kv._store.has(EBAY_SANDBOX_INSIGHTS_APP_TOKEN_KV_KEY), true);
      assert.equal(calledUrls.length, 2);
      for (const u of calledUrls) {
        assert.equal(new URL(u).hostname, 'api.sandbox.ebay.com');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('rejects non-sandbox hostnames in assertSandboxInsightsUrl', () => {
    assert.throws(() => assertSandboxInsightsUrl('https://api.ebay.com/buy/marketplace_insights/v1_beta/item_sales/search'), /api\.sandbox\.ebay\.com/);
    assert.throws(() => assertSandboxInsightsUrl('http://api.sandbox.ebay.com/identity/v1/oauth2/token'), /api\.sandbox\.ebay\.com/);
    assert.equal(
      assertSandboxInsightsUrl('https://api.sandbox.ebay.com/identity/v1/oauth2/token'),
      'https://api.sandbox.ebay.com/identity/v1/oauth2/token'
    );
  });

  it('GET /api/comps/capabilities in Production makes 0 outbound fetch calls and returns honest asking-prices status', async () => {
    const db = createMockD1();
    db._raw.prepare("INSERT INTO users (id, email, password_hash, name, token_version) VALUES (?, 'p20@test.com', 'h', 'Owner', 1)").run(USER_ID);
    const jwt = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const kv = createMockKv();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected fetch in Production capabilities endpoint');
    };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/comps/capabilities?force=1', {
        headers: { Cookie: `auth_token=${jwt}` }
      });
      const res = await onRequestCapabilitiesGet({
        request: req,
        env: {
          DB: db,
          JWT_SECRET: TEST_JWT_SECRET,
          RATE_LIMIT_KV: kv,
          EBAY_ENV: 'production',
          EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED: 'true',
          EBAY_SANDBOX_CLIENT_ID: 'App-SBX-123',
          EBAY_SANDBOX_CLIENT_SECRET: 'sec'
        }
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.marketplace_insights, 'blocked_unapproved_prod');
      assert.equal(body.active_asking_prices, 'available');
      assert.equal(body.external_sold_comps, 'unavailable');
      assert.equal(body.own_outpost_history, 'available');
      assert.equal(body.sold_source, 'own_outpost_history');
      assert.equal(body.subrequest_count, 0);
      assert.match(body.status_note, /asking prices/i);
      assert.equal(kv._store.size, 0, 'Production must never cache available Insights status');
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Phase 2.0: Token-Exact Scopes & oauth-status Additive Fields', () => {
  it('enforces token-exact matching across the 18-scope contract and full write scopes satisfy reads', () => {
    assert.equal(hasSellFulfillmentReadScope(EBAY_SCOPE_SELL_FULFILLMENT), true);
    assert.equal(hasSellFulfillmentWriteScope(EBAY_SCOPE_SELL_FULFILLMENT), true);
    assert.equal(hasSellMarketingReadScope(EBAY_SCOPE_SELL_MARKETING), true);
    assert.equal(hasSellMarketingWriteScope(EBAY_SCOPE_SELL_MARKETING_READONLY), false);
    assert.equal(hasSellMarketingWriteScope(EBAY_SCOPE_SELL_MARKETING), true);
    assert.equal(hasSellPaymentDisputeScope(EBAY_SCOPE_SELL_PAYMENT_DISPUTE), true);
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_OFFER), true);
    assert.equal(hasCommerceShippingScope(EBAY_SCOPE_COMMERCE_SHIPPING), true);
    assert.equal(hasCommerceNotificationSubscriptionScope(EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION), true);
    assert.equal(hasSellListingScope(EBAY_SCOPE_SELL_LISTING), true);
    assert.equal(hasSellReturnScope(EBAY_SCOPE_SELL_RETURN), true);
    assert.equal(hasSellCancellationScope(EBAY_SCOPE_SELL_CANCELLATION), true);
    assert.equal(hasSellInquiryScope(EBAY_SCOPE_SELL_INQUIRY), true);
    assert.equal(hasCommerceCatalogReadScope(EBAY_SCOPE_COMMERCE_CATALOG_READONLY), true);
    assert.equal(hasSellInventoryMappingScope(EBAY_SCOPE_SELL_INVENTORY_MAPPING), true);

    const inboxMissingDispute = evaluateEbayConnectionCapabilities(
      `${EBAY_SCOPE_SELL_RETURN} ${EBAY_SCOPE_SELL_CANCELLATION} ${EBAY_SCOPE_SELL_INQUIRY}`
    );
    assert.equal(inboxMissingDispute.capability_flags.inbox, false);

    const inboxWithPaymentDispute = evaluateEbayConnectionCapabilities(
      `${EBAY_SCOPE_SELL_RETURN} ${EBAY_SCOPE_SELL_CANCELLATION} ${EBAY_SCOPE_SELL_INQUIRY} ${EBAY_SCOPE_SELL_PAYMENT_DISPUTE}`
    );
    assert.equal(inboxWithPaymentDispute.capability_flags.inbox, true);

    const partial = evaluateEbayConnectionCapabilities(EBAY_SCOPE_SELL_ANALYTICS_READONLY);
    assert.equal(partial.capability_flags.traffic, true);
    assert.equal(partial.capability_flags.offers, false);
    assert.equal(partial.reconsent_needed, true);
    for (const label of partial.missing_feature_labels) {
      assert.doesNotMatch(label, /sell\.|commerce\.|api_scope/i);
    }
  });

  it('GET /api/ebay/oauth-status returns full ready state on the 18 verified scopes when EBAY_RECONSENT_READY is true', async () => {
    const db = createMockD1();
    db._raw.prepare("INSERT INTO users (id, email, password_hash, name, token_version) VALUES (?, 'p20@test.com', 'h', 'Owner', 1)").run(USER_ID);
    const encA = await encryptToken('a-tok', TEST_ENC_KEY);
    const encR = await encryptToken('r-tok', TEST_ENC_KEY);
    const future = new Date(Date.now() + 86400000 * 90).toISOString();
    const all18Scopes = [
      'https://api.ebay.com/oauth/api_scope',
      'https://api.ebay.com/oauth/api_scope/sell.finances',
      EBAY_SCOPE_SELL_FULFILLMENT,
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
      'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
      EBAY_SCOPE_SELL_ANALYTICS_READONLY,
      EBAY_SCOPE_SELL_MARKETING,
      EBAY_SCOPE_SELL_OFFER,
      EBAY_SCOPE_COMMERCE_SHIPPING,
      EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION,
      EBAY_SCOPE_SELL_LISTING,
      EBAY_SCOPE_SELL_RETURN,
      EBAY_SCOPE_SELL_CANCELLATION,
      EBAY_SCOPE_SELL_INQUIRY,
      EBAY_SCOPE_SELL_PAYMENT_DISPUTE,
      EBAY_SCOPE_COMMERCE_CATALOG_READONLY,
      EBAY_SCOPE_SELL_INVENTORY_MAPPING
    ].join(' ');
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('t18', ?, ?, ?, ?, ?, ?)
    `).run(USER_ID, encA, encR, future, future, all18Scopes);

    const jwt = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const req = new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', {
      headers: { Cookie: `auth_token=${jwt}` }
    });
    const res = await getOauthStatus({
      request: req,
      env: { DB: db, JWT_SECRET: TEST_JWT_SECRET, EBAY_RECONSENT_READY: 'true' }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.connected, true);
    assert.equal(body.reconsent_ready, true);
    assert.equal(body.reconsent_needed, false);
    assert.equal(body.capability_flags.inbox, true);
    assert.equal(body.capability_flags.promotions, true);
    assert.equal(body.scope_flags.has_sell_fulfillment, true);
    assert.equal(body.scope_flags.has_sell_fulfillment_read, true);
    assert.equal(body.scope_flags.has_sell_fulfillment_write, true);
    assert.equal(body.scope_flags.has_sell_marketing, true);
    assert.equal(body.scope_flags.has_sell_marketing_write, true);
    assert.equal(body.scope_flags.has_sell_payment_dispute, true);
    assert.equal('has_sell_dispute' in body.scope_flags, false);
    assert.deepEqual(body.missing_feature_labels, []);
  });

  it('GET /api/ebay/oauth-status preserves machine fields and adds capability_flags + plain missing_feature_labels', async () => {
    const db = createMockD1();
    db._raw.prepare("INSERT INTO users (id, email, password_hash, name, token_version) VALUES (?, 'p20@test.com', 'h', 'Owner', 1)").run(USER_ID);
    const encA = await encryptToken('a-tok', TEST_ENC_KEY);
    const encR = await encryptToken('r-tok', TEST_ENC_KEY);
    const future = new Date(Date.now() + 86400000 * 90).toISOString();
    const rawScopes = `${EBAY_SCOPE_SELL_ANALYTICS_READONLY} ${EBAY_SCOPE_SELL_MARKETING_READONLY}`;
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('t1', ?, ?, ?, ?, ?, ?)
    `).run(USER_ID, encA, encR, future, future, rawScopes);

    const jwt = await createToken({ userId: USER_ID, tv: 1 }, TEST_JWT_SECRET);
    const req = new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', {
      headers: { Cookie: `auth_token=${jwt}` }
    });
    const res = await getOauthStatus({ request: req, env: { DB: db, JWT_SECRET: TEST_JWT_SECRET } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.connected, true);
    assert.equal(body.scopes, rawScopes);
    assert.equal(body.reconsent_ready, false);
    assert.equal(body.reconsent_needed, true);
    assert.equal(body.scope_flags.has_sell_marketing, true);
    assert.equal(body.scope_flags.has_sell_marketing_write, false);
    assert.equal(body.capability_flags.traffic, true);
    assert.equal(body.capability_flags.promotions, false);
    assert.ok(Array.isArray(body.missing_feature_labels) && body.missing_feature_labels.length > 0);
    for (const label of body.missing_feature_labels) {
      assert.doesNotMatch(label, /sell\.|commerce\.|API|HTTP/i);
    }
  });
});

describe('Phase 2.0: Honest Production Comps Copy & Static Guards', () => {
  it('labels Browse active comps honestly as asking prices and sold comps as own sold history', () => {
    const activeGuidance = evaluatePricingGuidance({
      item: { current_list_price: 50, true_total_cost: 20 },
      activeSnapshot: { status: 'success', valid_count: 5, median_landed: 55, fetched_at: new Date().toISOString() },
      soldComps: []
    });
    assert.match(activeGuidance.benchmark_label, /asking prices \(not sold prices\)/i);
    assert.doesNotMatch(activeGuidance.benchmark_label, /Browse API/i);

    const soldGuidance = evaluatePricingGuidance({
      item: { current_list_price: 50, true_total_cost: 20 },
      activeSnapshot: null,
      soldComps: [
        { source: 'ebay_sold', is_valid: 1, landed_cost: 45, observed_at: new Date().toISOString(), snapshot_id: 's1' },
        { source: 'ebay_sold', is_valid: 1, landed_cost: 50, observed_at: new Date().toISOString(), snapshot_id: 's1' },
        { source: 'ebay_sold', is_valid: 1, landed_cost: 55, observed_at: new Date().toISOString(), snapshot_id: 's1' }
      ]
    });
    assert.equal(soldGuidance.benchmark_label, 'Your sold history');
    assert.doesNotMatch(soldGuidance.benchmark_label, /Marketplace Insights/i);
  });

  it('static lint guard rejects Marketplace Insights URL/scope outside ebayInsightsGuard.js', () => {
    const bad = 'fetch("https://api.ebay.com/buy/marketplace_insights/v1_beta/item_sales/search");';
    const badScope = 'const s = "https://api.ebay.com/oauth/api_scope/buy.marketplace.insights";';
    assert.equal(checkMarketplaceInsightsRestriction(bad, 'functions/api/comps/pricing.js').length, 1);
    assert.equal(checkMarketplaceInsightsRestriction(badScope, 'functions/api/ebay/tokenHelper.js').length, 1);
    assert.equal(checkMarketplaceInsightsRestriction(bad, 'functions/utils/ebayInsightsGuard.js').length, 0);
  });

  it('owner-facing UI files contain zero raw scope names, Browse API, HTTP status leaks, or em dashes', () => {
    const files = [
      'src/components/EbayConnectBanner.jsx',
      'src/components/comps/MarketPositionCard.jsx',
      'src/components/edit/EditTabComps.jsx'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${rel} contains em dash`);
      assert.doesNotMatch(content, /Browse API/i, `${rel} leaks Browse API`);
      assert.doesNotMatch(content, /Marketplace Insights/i, `${rel} leaks Marketplace Insights`);
      assert.doesNotMatch(content, /\(HTTP\s+\$\{/i, `${rel} leaks raw HTTP status`);
    }
    const banner = fs.readFileSync(path.join(ROOT, 'src/components/EbayConnectBanner.jsx'), 'utf8');
    assert.match(banner, /\$0\.00/);
    assert.match(banner, /isEbayReconsentReady\s*=\s*false/);
    assert.doesNotMatch(banner, /developer\.ebay\.com/i);
    assert.doesNotMatch(banner, /Finances API|Inventory API/i);
    assert.doesNotMatch(banner, /sell\.analytics\.readonly|sell\.inventory write:/i);
  });
});
