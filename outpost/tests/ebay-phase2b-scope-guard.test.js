import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { onRequestGet as getOauthStatus } from '../functions/api/ebay/oauth-status.js';
import { onRequestPost as createListingPost } from '../functions/api/ebay/create-listing.js';
import { onRequestPost as pushSkuPost } from '../functions/api/ebay/push-sku.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import {
  EBAY_SCOPE_SELL_INVENTORY,
  EBAY_SCOPE_SELL_INVENTORY_READONLY,
  parseEbayScopes,
  hasEbayScope,
  hasSellInventoryReadScope,
  hasSellInventoryWriteScope
} from '../functions/utils/ebayScopes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-phase2b-minimum-32-bytes-length';
const TEST_ENC_KEY = 'test-enc-key-phase2b-32-bytes-length-ok!';
const USER_ID = 'usr-p2b-scope';
const ITEM_ID = 'item-p2b-scope';
const LISTING_ID = '112233445566';
const BASE_SCOPE = 'https://api.ebay.com/oauth/api_scope';
const WRITE_SCOPES = `${BASE_SCOPE} https://api.ebay.com/oauth/api_scope/sell.inventory`;
const READONLY_SCOPES = `${BASE_SCOPE} https://api.ebay.com/oauth/api_scope/sell.inventory.readonly`;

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
      return statements.map(s => s.run());
    }
  };
}

async function buildFixture(scopes) {
  const db = createMockD1();
  db._raw.prepare(`
    INSERT INTO users (id, email, password_hash, name, token_version)
    VALUES (?, 'p2b@techtrek.test', 'hash', 'Scope Seller', 1)
  `).run(USER_ID);

  const encAccess = await encryptToken('ebay-access-token-p2b', TEST_ENC_KEY);
  const encRefresh = await encryptToken('ebay-refresh-token-p2b', TEST_ENC_KEY);
  const futureExp = new Date(Date.now() + 7200 * 1000).toISOString();
  const farFuture = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

  db._raw.prepare(`
    INSERT INTO ebay_oauth_tokens (
      id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at
    ) VALUES ('tok-p2b', ?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(USER_ID, encAccess, encRefresh, futureExp, farFuture, scopes || '');

  db._raw.prepare(`
    INSERT INTO auction_invoices (id, user_id, invoice_ref)
    VALUES ('inv-1', ?, 'INV-P2B')
  `).run(USER_ID);

  db._raw.prepare(`
    INSERT INTO auction_items (
      id, user_id, invoice_id, item_name, sku, unit_price, true_total_cost,
      current_list_price, est_shipping_cost, platform_flat_fee, platform_fee_pct,
      status, ebay_listing_id
    ) VALUES (?, ?, 'inv-1', 'Phase 2B Scope Guard Test Item', 'OP-P2B-0001', 10, 10, 40, 0, 0, 0, 'Listed', ?)
  `).run(ITEM_ID, USER_ID, LISTING_ID);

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

function stubFetchEbayInventorySuccess() {
  const originalFetch = globalThis.fetch;
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.includes('/ws/api.dll')) {
      throw new Error('Trading XML must never be called');
    }
    if (method === 'GET' && u.includes('/sell/inventory/v1/offer?')) {
      return json({
        offers: [{
          offerId: 'OFFER-P2B-1',
          sku: 'OP-P2B-0001',
          status: 'PUBLISHED',
          listing: { listingId: LISTING_ID, listingStatus: 'ACTIVE' }
        }],
        total: 1
      });
    }
    if (method === 'GET' && u.includes('/sell/inventory/v1/offer/')) {
      return json({
        offerId: 'OFFER-P2B-1',
        sku: 'OP-P2B-0001',
        status: 'PUBLISHED',
        listing: { listingId: LISTING_ID, listingStatus: 'ACTIVE' },
        pricingSummary: { price: { currency: 'USD', value: '55.00' } }
      });
    }
    if (u.includes('/sell/inventory/v1/inventory_item/OP-P2B-0001')) {
      if (method === 'GET') {
        return json({
          sku: 'OP-P2B-0001',
          condition: 'USED_GOOD',
          product: { title: 'Phase 2B Scope Guard Test Item', description: 'Body' },
          availability: { shipToLocationAvailability: { quantity: 1 } }
        });
      }
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT' && u.includes('/sell/inventory/v1/offer/')) {
      return json({});
    }
    if (method === 'POST' && u.includes('/sell/inventory/v1/bulk_update_price_quantity')) {
      return json({ responses: [{ statusCode: 200, sku: 'OP-P2B-0001', offerId: 'OFFER-P2B-1' }] });
    }
    return json({});
  };
  return () => { globalThis.fetch = originalFetch; };
}

describe('Phase 2B eBay scope helper token-exact parsing', () => {
  test('parseEbayScopes splits on whitespace and drops empty tokens', () => {
    assert.deepEqual(parseEbayScopes('  a  b\tc\n'), ['a', 'b', 'c']);
    assert.deepEqual(parseEbayScopes(''), []);
    assert.deepEqual(parseEbayScopes(null), []);
  });

  test('sell.inventory.readonly grants read but never write access', () => {
    assert.equal(hasSellInventoryReadScope(READONLY_SCOPES), true);
    assert.equal(hasSellInventoryWriteScope(READONLY_SCOPES), false);
    assert.equal(hasSellInventoryReadScope(EBAY_SCOPE_SELL_INVENTORY_READONLY), true);
    assert.equal(hasSellInventoryWriteScope(EBAY_SCOPE_SELL_INVENTORY_READONLY), false);
  });

  test('sell.inventory write scope grants both read and write access', () => {
    assert.equal(hasSellInventoryReadScope(WRITE_SCOPES), true);
    assert.equal(hasSellInventoryWriteScope(WRITE_SCOPES), true);
    assert.equal(hasSellInventoryReadScope('sell.inventory'), true);
    assert.equal(hasSellInventoryWriteScope('sell.inventory'), true);
  });

  test('exact token matching rejects substring collisions', () => {
    // A substring check for sell.inventory would falsely match the readonly URI
    assert.equal(hasEbayScope(EBAY_SCOPE_SELL_INVENTORY_READONLY, EBAY_SCOPE_SELL_INVENTORY), false);
    assert.equal(hasEbayScope('https://api.ebay.com/oauth/api_scope/sell.inventory.readonly', EBAY_SCOPE_SELL_INVENTORY), false);
    assert.equal(hasEbayScope('sell.inventory.readonly', EBAY_SCOPE_SELL_INVENTORY), false);
    assert.equal(hasEbayScope('https://api.ebay.com/oauth/api_scope', EBAY_SCOPE_SELL_INVENTORY), false);
  });
});

describe('Phase 2B oauth-status scope flags', () => {
  test('readonly token sets has_sell_inventory true and has_sell_inventory_write false', async () => {
    const { env, cookie } = await buildFixture(READONLY_SCOPES);
    const req = new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', {
      headers: { Cookie: cookie }
    });
    const res = await getOauthStatus({ request: req, env });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.connected, true);
    assert.equal(body.scope_flags.has_sell_inventory, true);
    assert.equal(body.scope_flags.has_sell_inventory_write, false);
  });

  test('write token sets both has_sell_inventory and has_sell_inventory_write true', async () => {
    const { env, cookie } = await buildFixture(WRITE_SCOPES);
    const req = new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', {
      headers: { Cookie: cookie }
    });
    const res = await getOauthStatus({ request: req, env });
    const body = await res.json();
    assert.equal(body.scope_flags.has_sell_inventory, true);
    assert.equal(body.scope_flags.has_sell_inventory_write, true);
  });

  test('bare scope token forms report the same flags', async () => {
    const readonly = await buildFixture('sell.inventory.readonly');
    const readonlyRes = await getOauthStatus({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', { headers: { Cookie: readonly.cookie } }),
      env: readonly.env
    });
    const readonlyBody = await readonlyRes.json();
    assert.equal(readonlyBody.scope_flags.has_sell_inventory, true);
    assert.equal(readonlyBody.scope_flags.has_sell_inventory_write, false);

    const write = await buildFixture('sell.inventory');
    const writeRes = await getOauthStatus({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', { headers: { Cookie: write.cookie } }),
      env: write.env
    });
    const writeBody = await writeRes.json();
    assert.equal(writeBody.scope_flags.has_sell_inventory, true);
    assert.equal(writeBody.scope_flags.has_sell_inventory_write, true);
  });

  test('missing inventory scope sets both flags false', async () => {
    const { env, cookie } = await buildFixture(BASE_SCOPE);
    const res = await getOauthStatus({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', { headers: { Cookie: cookie } }),
      env
    });
    const body = await res.json();
    assert.equal(body.scope_flags.has_sell_inventory, false);
    assert.equal(body.scope_flags.has_sell_inventory_write, false);
  });
});

describe('Landing gateway D1 binding alignment', () => {
  test('landing wrangler DB binding targets outpost-db so OAuth write, disconnect, and status share one row', () => {
    const wrangler = JSON.parse(fs.readFileSync(path.join(__dirname, '../../landing/wrangler.jsonc'), 'utf8'));
    const db = (wrangler.d1_databases || []).find(d => d.binding === 'DB');
    assert.ok(db, 'landing/wrangler.jsonc must declare the DB binding');
    assert.equal(db.database_name, 'outpost-db');
    assert.equal(db.database_id, 'c41ad6c7-26f1-4ca8-9af8-82990ccb4566');
  });
});

describe('Landing gateway eBay identity scope alignment', () => {
  const oauthPath = path.join(__dirname, '../../landing/src/gateway/ebayOAuth.js');
  const webhookPath = path.join(__dirname, '../../landing/src/gateway/ebayWebhook.js');
  const oauthSrc = fs.readFileSync(oauthPath, 'utf8');
  const webhookSrc = fs.readFileSync(webhookPath, 'utf8');

  test('EBAY_ACG_SCOPES holds the exact 18 verified Production URIs', () => {
    const block = oauthSrc.match(/const EBAY_ACG_SCOPES = \[([\s\S]*?)\]\.join\(' '\);/);
    assert.ok(block, 'EBAY_ACG_SCOPES array literal must exist in landing/src/gateway/ebayOAuth.js');
    const scopes = (block[1].match(/'([^']+)'/g) || []).map(s => s.slice(1, -1));
    const expected = [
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
    assert.equal(scopes.length, 18);
    assert.deepEqual([...scopes].sort(), [...expected].sort());
    assert.ok(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.fulfillment'));
    assert.ok(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.marketing'));
    assert.ok(scopes.includes('https://api.ebay.com/oauth/api_scope/sell.payment.dispute'));
    assert.equal(scopes.some(s => s.endsWith('/sell.fulfillment.readonly')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.marketing.readonly')), false);
    assert.equal(scopes.some(s => s.endsWith('/sell.dispute')), false);
    assert.equal(scopes.some(s => s.includes('marketplace.insights')), false);
  });

  test('ebay_user_id identity fallback stays aligned with MARKETPLACE_ACCOUNT_DELETION matching', () => {
    assert.match(oauthSrc, /ebayUserId = idData\.userId \|\| null/);
    assert.match(oauthSrc, /ebayUsername = idData\.username \|\| null/);
    const deletionBlock = webhookSrc.match(/if \(eventType === 'MARKETPLACE_ACCOUNT_DELETION'\) \{[\s\S]*?return;/);
    assert.ok(deletionBlock, 'MARKETPLACE_ACCOUNT_DELETION branch must exist in landing/src/gateway/ebayWebhook.js');
    assert.match(deletionBlock[0], /DELETE FROM ebay_oauth_tokens WHERE ebay_user_id IN/);
    assert.match(deletionBlock[0], /ebay_username IN/);
    assert.match(deletionBlock[0], /userId/);
    assert.match(deletionBlock[0], /username/);
  });
});

describe('Outpost eBay username display alignment', () => {
  test('landing callback persists ebay_username beside ebay_user_id', () => {
    const oauthSrc = fs.readFileSync(path.join(__dirname, '../../landing/src/gateway/ebayOAuth.js'), 'utf8');
    assert.match(oauthSrc, /scopes, ebay_user_id, ebay_username\)/);
    assert.match(oauthSrc, /ebay_username = excluded\.ebay_username/);
    assert.match(oauthSrc, /ebayUserId \?\? null,\s*\n\s*ebayUsername \?\? null/);
  });

  test('landing webhook deletion matches ebay_user_id and ebay_username with positional binds', () => {
    const webhookSrc = fs.readFileSync(path.join(__dirname, '../../landing/src/gateway/ebayWebhook.js'), 'utf8');
    const deletionBlock = webhookSrc.match(/if \(eventType === 'MARKETPLACE_ACCOUNT_DELETION'\) \{[\s\S]*?return;/);
    assert.ok(deletionBlock, 'MARKETPLACE_ACCOUNT_DELETION branch must exist in landing/src/gateway/ebayWebhook.js');
    assert.match(deletionBlock[0], /WHERE ebay_user_id IN \(\$\{placeholders\}\) OR ebay_username IN \(\$\{placeholders\}\)/);
    assert.match(deletionBlock[0], /\.bind\(\.\.\.ebayIdentifiers, \.\.\.ebayIdentifiers\)/);
  });

  test('oauth-status returns ebay_username alongside ebay_user_id', async () => {
    const { env, cookie, db } = await buildFixture(WRITE_SCOPES);
    db._raw.prepare('UPDATE ebay_oauth_tokens SET ebay_user_id = ?, ebay_username = ? WHERE user_id = ?')
      .run('VsciTLHxRwm', 'tt_globetrotter', USER_ID);
    const res = await getOauthStatus({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', { headers: { Cookie: cookie } }),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ebay_user_id, 'VsciTLHxRwm');
    assert.equal(body.ebay_username, 'tt_globetrotter');
  });

  test('oauth-status returns null ebay_username when the column is empty', async () => {
    const { env, cookie } = await buildFixture(WRITE_SCOPES);
    const res = await getOauthStatus({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/oauth-status', { headers: { Cookie: cookie } }),
      env
    });
    const body = await res.json();
    assert.equal(body.ebay_username, null);
    assert.equal(body.ebay_user_id, null);
  });
});

describe('Phase 2B write endpoint preflight guards', () => {
  test('create-listing returns 403 EBAY_WRITE_SCOPE_REQUIRED when write scope is missing', async () => {
    const { env, cookie } = await buildFixture(READONLY_SCOPES);
    env.DB._raw.prepare('UPDATE auction_items SET ebay_listing_id = NULL WHERE id = ?').run(ITEM_ID);
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected eBay call');
    };
    try {
      const req = new Request('http://localhost:3001/api/ebay/create-listing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: ITEM_ID, price: 59.99, use_ai: false })
      });
      const res = await createListingPost({ request: req, env });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.code, 'EBAY_WRITE_SCOPE_REQUIRED');
      assert.match(body.error, /reconnect eBay/i);
      assert.equal(fetchCalls, 0, 'No eBay write call may run without the write scope');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('create-listing returns 409 LISTING_ALREADY_EXISTS on already-linked item (split Publish vs Push)', async () => {
    const { env, cookie } = await buildFixture(WRITE_SCOPES);
    const restore = stubFetchEbayInventorySuccess();
    try {
      const req = new Request('http://localhost:3001/api/ebay/create-listing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: ITEM_ID, price: 59.99, use_ai: false })
      });
      const res = await createListingPost({ request: req, env });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.code, 'LISTING_ALREADY_EXISTS');
    } finally {
      restore();
    }
  });

  test('push-sku returns 403 EBAY_WRITE_SCOPE_REQUIRED when write scope is missing', async () => {
    const { env, cookie } = await buildFixture(READONLY_SCOPES);
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected eBay call');
    };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/push-sku', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: ITEM_ID })
      });
      const res = await pushSkuPost({ request: req, env });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.code, 'EBAY_WRITE_SCOPE_REQUIRED');
      assert.match(body.error, /reconnect eBay/i);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('push-sku pushes the SKU when write scope is present', async () => {
    const { env, cookie } = await buildFixture(WRITE_SCOPES);
    const restore = stubFetchEbayInventorySuccess();
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/push-sku', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_id: ITEM_ID })
      });
      const res = await pushSkuPost({ request: req, env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.sku, 'OP-P2B-0001');
    } finally {
      restore();
    }
  });

  test('reprice-apply returns 403 EBAY_WRITE_SCOPE_REQUIRED when eBay sync needs write scope', async () => {
    const { env, cookie, db } = await buildFixture(READONLY_SCOPES);
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected eBay call');
    };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ items: [{ id: ITEM_ID, suggested_price: 55 }] })
      });
      const res = await repriceApplyPost({ request: req, env });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.code, 'EBAY_WRITE_SCOPE_REQUIRED');
      assert.match(body.error, /reconnect eBay/i);
      assert.equal(fetchCalls, 0);
      const row = db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(ITEM_ID);
      assert.equal(row.current_list_price, 40, 'No D1 batch may run when the preflight returns 403');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('reprice-apply keeps local D1 updates when eBay sync is disabled without write scope', async () => {
    const { env, cookie, db } = await buildFixture(READONLY_SCOPES);
    const req = new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ items: [{ id: ITEM_ID, suggested_price: 55, sync_ebay: false }] })
    });
    const res = await repriceApplyPost({ request: req, env });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.updated_count, 1);
    assert.equal(body.results[0].ebay_sync_status, 'skipped');
    const row = db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(ITEM_ID);
    assert.equal(row.current_list_price, 55);
  });

  test('reprice-apply syncs the price to eBay when write scope is present', async () => {
    const { env, cookie, db } = await buildFixture(WRITE_SCOPES);
    const restore = stubFetchEbayInventorySuccess();
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ items: [{ id: ITEM_ID, suggested_price: 55 }] })
      });
      const res = await repriceApplyPost({ request: req, env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.results[0].ebay_sync_status, 'success');
      const row = db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(ITEM_ID);
      assert.equal(row.current_list_price, 55);
    } finally {
      restore();
    }
  });

});


