import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { createToken } from '../functions/utils/auth.js';
import {
  fetchBrowseLegacyActiveListing,
  fetchCanonicalInventorySnapshots,
  MAX_BROWSE_LEGACY_FALLBACK_PER_PULL
} from '../functions/api/ebay/tokenHelper.js';
import { executeEbayPull } from '../functions/api/ebay/sync-all.js';
import { runAttentionDetection } from '../functions/utils/attentionEngine.js';
import { onRequestPost as migrateItemPost } from '../functions/api/ebay/migrate-item.js';
import { onRequestGet as enrichedGet } from '../functions/api/items/enriched.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const TEST_TOKEN_ENCRYPTION_KEY = 'test-dedicated-token-encryption-key-32b';
const TEST_USER_ID = 'usr-legacy-test-1';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql);
      return {
        _isSelect: isSelect,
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
          if (isSelect) {
            return { success: true, results: db.prepare(sql).all(...boundParams) };
          }
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(stmts) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    }
  };
}

async function seedUserAndEbayToken(mockDb, {
  scope = 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment'
} = {}) {
  mockDb._raw.prepare(
    `INSERT INTO users (id, email, password_hash, name, token_version, status) VALUES (?, ?, 'hash', 'Legacy Test', 1, 'Active')`
  ).run(TEST_USER_ID, 'legacy-test@example.com');
  mockDb._raw.prepare(
    `INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total) VALUES ('inv-leg-1', ?, 'INV-LEG-1', 100.0)`
  ).run(TEST_USER_ID);

  const encAccess = await encryptToken('mock-user-access-token', TEST_TOKEN_ENCRYPTION_KEY);
  const encRefresh = await encryptToken('mock-user-refresh-token', TEST_TOKEN_ENCRYPTION_KEY);
  const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
  const refreshFutureIso = new Date(Date.now() + 30 * 86400 * 1000).toISOString();

  mockDb._raw.prepare(
    `INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
     VALUES ('tok-1', ?, ?, ?, ?, ?, ?)`
  ).run(TEST_USER_ID, encAccess, encRefresh, futureIso, refreshFutureIso, scope);
}

function seedItem(mockDb, {
  id,
  sku,
  name = 'Test Legacy Item',
  status = 'Listed',
  listingId = null,
  offerId = null,
  invSku = null,
  price = 49.99
}) {
  mockDb._raw.prepare(
    `INSERT INTO auction_items (
      id, user_id, invoice_id, item_name, sku, status, listing_status,
      ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
      current_list_price, quantity, date_listed
    ) VALUES (?, ?, 'inv-leg-1', ?, ?, ?, 'Active', ?, ?, ?, ?, 1, datetime('now', '-5 days'))`
  ).run(id, TEST_USER_ID, name, sku, status, listingId, offerId, invSku, price);
}

async function makeAuthedRequest(url, { method = 'GET', body = null } = {}) {
  const jwt = await createToken({ userId: TEST_USER_ID, tv: 1 }, TEST_JWT_SECRET, 3600);
  const headers = { Authorization: `Bearer ${jwt}` };
  if (body !== null) headers['Content-Type'] = 'application/json';
  return new Request(url, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {})
  });
}

describe('Non-Inventory Browse Fallback, Preview-First Migrate, and Enriched Channel Hardening', () => {
  let originalFetch;
  let mockDb;
  let env;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    mockDb = createMockD1();
    await seedUserAndEbayToken(mockDb);
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
      EBAY_CLIENT_ID: 'test-client-id',
      EBAY_CLIENT_SECRET: 'test-client-secret'
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('fetchBrowseLegacyActiveListing omits fieldgroups=COMPACT, cancels non-200 body, and rejects OUT_OF_STOCK / ended items', async () => {
    let cancelCalled = false;
    let calledUrl = '';
    globalThis.fetch = async (url) => {
      calledUrl = String(url);
      return {
        ok: false,
        status: 404,
        body: {
          cancel: async () => { cancelCalled = true; }
        }
      };
    };

    const miss = await fetchBrowseLegacyActiveListing(env, 'tok', '336931603010', 15000);
    assert.equal(miss.live, false);
    assert.equal(miss.status, 404);
    assert.equal(cancelCalled, true, 'must cancel non-200 response body');
    assert.ok(calledUrl.includes('/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=336931603010'));
    assert.equal(calledUrl.includes('fieldgroups=COMPACT'), false, 'must not pass invalid fieldgroups=COMPACT');

    globalThis.fetch = async () => new Response(JSON.stringify({
      title: 'Sold Out Item',
      estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'OUT_OF_STOCK', estimatedAvailableQuantity: 0 }]
    }), { status: 200 });

    const oos = await fetchBrowseLegacyActiveListing(env, 'tok', '336931603010', 15000);
    assert.equal(oos.live, false);
    assert.equal(oos.ended, true);
  });

  test('fetchCanonicalInventorySnapshots enforces MAX_BROWSE_LEGACY_FALLBACK_PER_PULL = 5 and resolves app token first', async () => {
    assert.equal(MAX_BROWSE_LEGACY_FALLBACK_PER_PULL, 5);
    const candidates = Array.from({ length: 8 }, (_, idx) => ({
      id: `item-leg-${idx}`,
      sku: `OP-261209-LEG${idx}`,
      status: 'Listed',
      ebay_listing_id: `33693160301${idx}`,
      ebay_offer_id: null,
      ebay_inventory_sku: null
    }));

    const browseCalls = [];
    let appTokenRequested = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) {
        appTokenRequested = true;
        return new Response(JSON.stringify({ access_token: 'app-browse-tok', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/inventory_item')) {
        return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 });
      }
      if (u.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        browseCalls.push(u);
        return new Response(JSON.stringify({
          title: 'Seller Hub Card',
          price: { value: '75.00', currency: 'USD' },
          estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const canonical = await fetchCanonicalInventorySnapshots(env, 'mock-user-access-token', {
      strict: false,
      legacyFallbackCandidates: candidates,
      userId: TEST_USER_ID
    });

    assert.equal(appTokenRequested, true);
    assert.equal(browseCalls.length, 5, 'Browse fallback must cap at 5 items per pull');
    assert.equal(canonical.stats.browse_fallback_checked, 5);
    assert.equal(canonical.stats.browse_fallback_live, 5);
    assert.equal(canonical.stats.browse_fallback_skipped_cap, 3);
    assert.equal(canonical.activeListings.length, 5);
    assert.equal(canonical.activeListings[0].source, 'browse_legacy_fallback');
    assert.equal(canonical.activeListings[0].sku, null);
  });

  test('Browse legacy fallback prevents false outpost_listed_missing_on_ebay Critical and downgrades listed_without_ebay_id to info', async () => {
    seedItem(mockDb, {
      id: 'item-sh-1',
      sku: 'OP-261209-AM3N',
      name: 'Seller Hub Live Listing',
      listingId: '336931603010',
      offerId: null
    });
    seedItem(mockDb, {
      id: 'item-miss-1',
      sku: 'OP-261209-MISS',
      name: 'Truly Ended Listing',
      listingId: '336999999999',
      offerId: null
    });
    seedItem(mockDb, {
      id: 'item-nolink-1',
      sku: 'OP-261107-S3G9',
      name: 'Unlinked Item',
      listingId: null,
      offerId: null
    });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-browse-tok', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/inventory_item')) {
        return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 });
      }
      if (u.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [] }), { status: 200 });
      }
      if (u.includes('legacy_item_id=336931603010')) {
        return new Response(JSON.stringify({
          title: 'Seller Hub Live Listing',
          price: { value: '49.99', currency: 'USD' },
          estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }]
        }), { status: 200 });
      }
      if (u.includes('legacy_item_id=336999999999')) {
        return new Response('{"errors":[{"errorId":11001}]}', { status: 404 });
      }
      return new Response('{}', { status: 200 });
    };

    const pullRes = await executeEbayPull(env, TEST_USER_ID, { manual: true, actor: 'jon_ui' });
    assert.equal(pullRes.httpStatus, 200);

    const attRes = await runAttentionDetection(env, TEST_USER_ID, { mode: 'full', trigger: 'manual' });
    assert.deepEqual(attRes.errors, []);

    const openAtt = mockDb._raw.prepare(
      `SELECT rule, severity, item_id, evidence_json FROM attention_items WHERE user_id = ? AND status = 'open'`
    ).all(TEST_USER_ID);

    const missingCriticals = openAtt.filter(r => r.rule === 'outpost_listed_missing_on_ebay');
    assert.equal(missingCriticals.length, 1, `Only truly missing 404 listing triggers Critical. Got rules: ${JSON.stringify(openAtt.map(r => ({ rule: r.rule, item_id: r.item_id, sev: r.severity })))}`);
    assert.equal(missingCriticals[0].item_id, 'item-miss-1');

    const shInfo = openAtt.find(r => r.rule === 'listed_without_ebay_id' && r.item_id === 'item-sh-1');
    assert.ok(shInfo, 'Seller Hub item with missing offer_id surfaces listed_without_ebay_id');
    assert.equal(shInfo.severity, 'info');
    const shEv = JSON.parse(shInfo.evidence_json);
    assert.equal(shEv.migrate_eligible, true);
    assert.equal(shEv.browse_verified, true);

    const unlinkedWarn = openAtt.find(r => r.rule === 'listed_without_ebay_id' && r.item_id === 'item-nolink-1');
    assert.ok(unlinkedWarn);
    assert.equal(unlinkedWarn.severity, 'warning');
  });

  test('Pre-existing open listed_without_ebay_id warning downgrades in place to info on post_pull without duplicating', async () => {
    seedItem(mockDb, {
      id: 'item-sh-downgrade',
      sku: 'OP-261209-AM3N',
      name: 'Seller Hub Live Card',
      listingId: '336931603010',
      offerId: null
    });

    const oldFirstSeen = '2026-12-10 00:00:00';
    mockDb._raw.prepare(
      `INSERT INTO attention_items (
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json,
        status, first_seen_at, last_seen_at, occurrence_count, created_at, updated_at
      ) VALUES (
        'att-existing-1', ?, 'listed_without_ebay_id', 'warning',
        'item:listed_without_ebay_id:item-sh-downgrade', 'item-sh-downgrade',
        'OP-261209-AM3N: Listed without ebay_offer_id', '{}',
        'open', ?, ?, 3, ?, ?
      )`
    ).run(TEST_USER_ID, oldFirstSeen, oldFirstSeen, oldFirstSeen, oldFirstSeen);

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-browse-tok', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/inventory_item')) {
        return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 });
      }
      if (u.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [] }), { status: 200 });
      }
      if (u.includes('legacy_item_id=336931603010')) {
        assert.equal(u.includes('fieldgroups=COMPACT'), false);
        return new Response(JSON.stringify({
          title: 'Seller Hub Live Card',
          price: { value: '49.99', currency: 'USD' },
          estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const pullRes = await executeEbayPull(env, TEST_USER_ID, { manual: true, actor: 'system_job' });
    assert.equal(pullRes.httpStatus, 200);

    const rows = mockDb._raw.prepare(
      `SELECT id, severity, title, evidence_json, status, first_seen_at, occurrence_count
       FROM attention_items
       WHERE user_id = ? AND fingerprint = 'item:listed_without_ebay_id:item-sh-downgrade'`
    ).all(TEST_USER_ID);
    assert.equal(rows.length, 1, 'must update existing row in place without duplicating');
    assert.equal(rows[0].id, 'att-existing-1');
    assert.equal(rows[0].severity, 'info');
    assert.equal(rows[0].status, 'open');
    assert.equal(rows[0].first_seen_at, oldFirstSeen);
    assert.equal(rows[0].occurrence_count, 4);
    assert.match(rows[0].title, /not yet migrated to Inventory API/i);
    const ev = JSON.parse(rows[0].evidence_json);
    assert.equal(ev.migrate_eligible, true);
    assert.equal(ev.browse_verified, true);
    assert.equal(ev.source, 'browse_legacy_fallback');
  });

  test('POST /api/items/:id/ebay/migrate enforces preview-first, defensive offerId lookup, sync_audit, and D1 safety on failure', async () => {
    seedItem(mockDb, {
      id: 'item-mig-1',
      sku: 'OP-261209-DKP7',
      name: 'Seller Hub Card',
      listingId: '336956286599',
      offerId: null
    });

    // 1. Execute without preview_token -> 400
    const noTokReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'execute' }
    });
    const noTokRes = await migrateItemPost({ request: noTokReq, env, params: { id: 'item-mig-1' } });
    assert.equal(noTokRes.status, 400);

    // 2. Preview mode -> 200 with preview_token, zero mutations
    let bulkMigrateCalled = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-browse-tok', expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [] }), { status: 404 });
      }
      if (u.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return new Response(JSON.stringify({
          title: 'Seller Hub Card',
          price: { value: '55.00', currency: 'USD' },
          estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }]
        }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/bulk_migrate_listing')) {
        bulkMigrateCalled = true;
        return new Response('{}', { status: 500 });
      }
      return new Response('{}', { status: 404 });
    };

    const prevReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'preview' }
    });
    const prevRes = await migrateItemPost({ request: prevReq, env, params: { id: 'item-mig-1' } });
    assert.equal(prevRes.status, 200);
    const prevJson = await prevRes.json();
    assert.equal(prevJson.mode, 'preview');
    assert.ok(prevJson.preview_token);
    assert.equal(bulkMigrateCalled, false);

    // 3. Execute with tampered token -> 409
    const badTokReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'execute', preview_token: `${prevJson.preview_token}tampered` }
    });
    const badTokRes = await migrateItemPost({ request: badTokReq, env, params: { id: 'item-mig-1' } });
    assert.equal(badTokRes.status, 409);

    // 4. Execute with eBay 25002 error -> 422, D1 unmutated, audit logged failed
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [] }), { status: 404 });
      }
      if (u.includes('/sell/inventory/v1/bulk_migrate_listing')) {
        return new Response(JSON.stringify({
          responses: [{
            listingId: '336956286599',
            statusCode: 400,
            errors: [{ errorId: 25002, message: 'The listing SKU cannot be null or empty.' }]
          }]
        }), { status: 207 });
      }
      return new Response('{}', { status: 404 });
    };

    const failReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'execute', preview_token: prevJson.preview_token }
    });
    const failRes = await migrateItemPost({ request: failReq, env, params: { id: 'item-mig-1' } });
    assert.equal(failRes.status, 422);
    const failJson = await failRes.json();
    assert.equal(failJson.code, 'EBAY_MISSING_CUSTOM_LABEL_SKU');
    const rowAfterFail = mockDb._raw.prepare('SELECT ebay_offer_id FROM auction_items WHERE id = ?').get('item-mig-1');
    assert.equal(rowAfterFail.ebay_offer_id, null);

    // 4b. Execute when bulk_migrate_listing returns 200 + sku with NO offerId and follow-up lookup returns [] -> 502, D1 unmutated, audit failed
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [] }), { status: 404 });
      }
      if (u.includes('/sell/inventory/v1/bulk_migrate_listing')) {
        return new Response(JSON.stringify({
          responses: [{
            listingId: '336956286599',
            statusCode: 200,
            inventoryItems: [{ sku: 'OP-261209-DKP7' }]
          }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const emptyOfferReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'execute', preview_token: prevJson.preview_token }
    });
    const emptyOfferRes = await migrateItemPost({ request: emptyOfferReq, env, params: { id: 'item-mig-1' } });
    assert.equal(emptyOfferRes.status, 502);
    const emptyOfferJson = await emptyOfferRes.json();
    assert.equal(emptyOfferJson.code, 'EBAY_MIGRATION_FAILED');
    const rowAfterEmptyOffer = mockDb._raw.prepare('SELECT ebay_offer_id FROM auction_items WHERE id = ?').get('item-mig-1');
    assert.equal(rowAfterEmptyOffer.ebay_offer_id, null);

    // 5. Execute when bulk_migrate_listing returns sku without offerId -> defensive getInventoryOffersBySku resolves offerId
    let offerLookupAfterMigrate = 0;
    let migratePayloadBody = null;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/bulk_migrate_listing')) {
        migratePayloadBody = JSON.parse(init.body);
        return new Response(JSON.stringify({
          responses: [{
            listingId: '336956286599',
            statusCode: 200,
            inventoryItems: [{ sku: 'OP-261209-DKP7' }]
          }]
        }), { status: 200 });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=OP-261209-DKP7')) {
        offerLookupAfterMigrate++;
        if (offerLookupAfterMigrate === 1) {
          return new Response(JSON.stringify({ offers: [] }), { status: 404 });
        }
        return new Response(JSON.stringify({
          offers: [{ offerId: 'off-998877', sku: 'OP-261209-DKP7', listing: { listingId: '336956286599' } }]
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const okReq = await makeAuthedRequest('https://techtrekgt.com/api/items/item-mig-1/ebay/migrate', {
      method: 'POST',
      body: { mode: 'execute', preview_token: prevJson.preview_token }
    });
    const okRes = await migrateItemPost({ request: okReq, env, params: { id: 'item-mig-1' } });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.success, true);
    assert.equal(okJson.ebay_offer_id, 'off-998877');
    assert.equal(okJson.ebay_inventory_sku, 'OP-261209-DKP7');
    assert.deepEqual(migratePayloadBody, { requests: [{ listingId: '336956286599' }] });

    const rowAfterOk = mockDb._raw.prepare('SELECT ebay_offer_id, ebay_inventory_sku FROM auction_items WHERE id = ?').get('item-mig-1');
    assert.equal(rowAfterOk.ebay_offer_id, 'off-998877');
    assert.equal(rowAfterOk.ebay_inventory_sku, 'OP-261209-DKP7');

    const auditRows = mockDb._raw.prepare(
      `SELECT phase, result FROM sync_audit WHERE item_id = ? AND operation = 'migrate_listing' ORDER BY rowid ASC`
    ).all('item-mig-1');
    assert.ok(auditRows.some(a => a.phase === 'intent'));
    assert.ok(auditRows.some(a => a.phase === 'outcome' && a.result === 'applied'));
  });

  test('GET /api/items/enriched returns HTTP 400 on unknown ?channel= and 200 on valid/all/omitted', async () => {
    seedItem(mockDb, {
      id: 'item-enr-1',
      sku: 'OP-261213-ASKC',
      name: 'Channel Test Item',
      listingId: '336956251847'
    });

    const badReq = await makeAuthedRequest('https://techtrekgt.com/api/items/enriched?channel=nonexistent_xyz');
    const badRes = await enrichedGet({ request: badReq, env });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.match(badJson.error, /Invalid channel filter/i);
    assert.match(badJson.error, /ebay/);

    for (const qs of ['', '?channel=all', '?channel=%20%20EBAY%20%20']) {
      const okReq = await makeAuthedRequest(`https://techtrekgt.com/api/items/enriched${qs}`);
      const okRes = await enrichedGet({ request: okReq, env });
      assert.equal(okRes.status, 200, `Expected 200 for query "${qs}"`);
    }
  });

  test('Zero em dashes in new and modified source/test files', () => {
    const filesToCheck = [
      'functions/api/ebay/tokenHelper.js',
      'functions/api/ebay/sync-all.js',
      'functions/utils/attentionEngine.js',
      'functions/api/ebay/migrate-item.js',
      'functions/api/items/enriched.js',
      'src/worker.js',
      'src/utils/auctionApi.js',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/AttentionView.jsx',
      'tests/t05-route-table-shadowing.test.js',
      'tests/legacy-ebay-fallback-migrate-channel.test.js'
    ];
    for (const rel of filesToCheck) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(text.includes('\u2014'), false, `Em dash found in ${rel}`);
    }
  });
});
