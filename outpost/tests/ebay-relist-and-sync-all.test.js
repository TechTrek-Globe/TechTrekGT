import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-relist-sync-jwt-secret-32-bytes!';
const TEST_MUSE_KEY = 'muse-relist-sync-test-key-secret';
const TEST_USER_ID = 'usr-relist-owner-1';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') results.push(await stmt.all());
        else if (typeof stmt.run === 'function') results.push(await stmt.run());
      }
      return results;
    },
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

describe('eBay Inventory API Relist & Sync All + 30m Cron Pipeline', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version)
      VALUES (?, 'relist@techtrekgt.com', 'hash', 'Relist Owner', 'Active', 1)
    `).run(TEST_USER_ID);
    const encAccess = await encryptToken('mock-ebay-access-token', TEST_JWT_SECRET);
    const encRefresh = await encryptToken('mock-ebay-refresh-token', TEST_JWT_SECRET);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
    `).run(
      TEST_USER_ID,
      encAccess,
      encRefresh,
      'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment https://api.ebay.com/oauth/api_scope/sell.finances'
    );
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
      VALUES ('inv-1', ?, 'INV-001', 25, '2026-07-01')
    `).run(TEST_USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, quantity, unit_price, true_total_cost
      ) VALUES (
        'item-2qxn', ?, 'inv-1', 'Ended Memorabilia Item', 'OP-260701-2QXN', 'Unsold', 'Ended',
        '336679170464', '426196245011', 'OP-260701-2QXN', 49.99, 0, 25, 25
      )
    `).run(TEST_USER_ID);
    db._raw.prepare(`
      INSERT INTO attention_items (
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json, status
      ) VALUES (
        'att-crit-1', ?, ?, 'critical', ?, 'item-2qxn', 'Ended listing conflict', '{}', 'open'
      )
    `).run(
      TEST_USER_ID,
      ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT,
      `item:${ATTENTION_RULES.STATUS_MISMATCH_LISTED_ENDED_OR_DRAFT}:item-2qxn`
    );
    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        sku_snapshot, title_snapshot,
        outpost_snapshot_json, ebay_snapshot_json,
        outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES (
        'snap-2qxn-old', ?, 'item-2qxn', '336679170464', '426196245011', 'OP-260701-2QXN',
        'OP-260701-2QXN', 'Ended Memorabilia Item',
        ?, ?,
        '{}', '{}', 'old-outpost-hash', 'old-ebay-hash'
      )
    `).run(
      TEST_USER_ID,
      JSON.stringify({
        title: 'Ended Memorabilia Item',
        listing_status: 'ended',
        quantity: 0,
        current_list_price: 49.99,
        image_urls: ['https://i.ebayimg.com/images/g/abc/s-l1600.jpg']
      }),
      JSON.stringify({
        title: 'Ended Memorabilia Item',
        listing_status: 'ended',
        quantity: 0,
        current_list_price: 49.99,
        image_urls: ['https://i.ebayimg.com/images/g/abc/s-l1600.jpg']
      })
    );

    env = {
      DB: db,
      JWT_SECRET: TEST_JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: TEST_JWT_SECRET,
      MUSE_API_KEY: TEST_MUSE_KEY,
      MUSE_OWNER_USER_ID: TEST_USER_ID
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('Gap 4 (Adjustment 4): previews 0 -> 1 qty bump, executes publishOffer with SKU/offer continuity, and auto-resolves Attention Critical', async () => {
    let putInvBody = null;
    let putOfferBody = null;
    let publishCalled = 0;

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: '426196245011',
            sku: 'OP-260701-2QXN',
            marketplaceId: 'EBAY_US',
            format: 'FIXED_PRICE',
            status: 'ENDED',
            availableQuantity: 0,
            pricingSummary: { price: { value: '49.99', currency: 'USD' } },
            listing: { listingId: '336679170464', listingStatus: 'ENDED' }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/inventory_item/OP-260701-2QXN') && (!init.method || init.method === 'GET')) {
        return new Response(JSON.stringify({
          sku: 'OP-260701-2QXN',
          condition: 'USED_EXCELLENT',
          product: { title: 'Ended Memorabilia Item' },
          availability: { shipToLocationAvailability: { quantity: 0 } }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/inventory_item/OP-260701-2QXN') && init.method === 'PUT') {
        putInvBody = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011') && init.method === 'PUT') {
        putOfferBody = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011/publish') && init.method === 'POST') {
        publishCalled++;
        return new Response(JSON.stringify({ listingId: '336999888777' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    };

    // 1. Preview
    const prevRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'preview', dry_run: true })
    }), env);
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.planned_quantity_bump, true);
    assert.equal(prevBody.planned_quantity, 1);
    assert.equal(prevBody.ebay_offer_id, '426196245011');
    assert.ok(prevBody.preview_token);

    // 2. Execute
    const execRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'execute',
        preview_token: prevBody.preview_token,
        idempotency_key: 'rel-2qxn-1'
      })
    }), env);
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();
    assert.equal(execBody.ebay_listing_id, '336999888777');
    assert.equal(execBody.ebay_offer_id, '426196245011');
    assert.equal(execBody.sku, 'OP-260701-2QXN');
    assert.equal(putInvBody?.availability?.shipToLocationAvailability?.quantity, 1);
    assert.equal(putOfferBody?.availableQuantity, 1);
    assert.equal(publishCalled, 1);

    // 3. Idempotent replay (does not call publishOffer again)
    const replayRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'execute',
        preview_token: prevBody.preview_token,
        idempotency_key: 'rel-2qxn-1'
      })
    }), env);
    assert.equal(replayRes.status, 200);
    assert.equal((await replayRes.json()).idempotent_replay, true);
    assert.equal(publishCalled, 1);

    // 4. Snapshot baseline refreshed to new listing ID + Active status BEFORE d1_only Attention run
    const snapRow = db._raw.prepare(
      "SELECT ebay_listing_id, ebay_offer_id, ebay_inventory_sku, outpost_snapshot_json, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = 'item-2qxn'"
    ).get(TEST_USER_ID);
    assert.ok(snapRow);
    assert.equal(snapRow.ebay_listing_id, '336999888777');
    assert.equal(snapRow.ebay_offer_id, '426196245011');
    assert.equal(snapRow.ebay_inventory_sku, 'OP-260701-2QXN');
    const outpostSnap = JSON.parse(snapRow.outpost_snapshot_json);
    const ebaySnap = JSON.parse(snapRow.ebay_snapshot_json);
    assert.equal(outpostSnap.listing_status, 'active');
    assert.equal(ebaySnap.listing_status, 'active');
    assert.equal(ebaySnap.quantity, 1);
    assert.equal(ebaySnap._meta?.fetch_source, 'relist_publish_offer');
    assert.equal(Array.isArray(ebaySnap.image_urls?.ordered) && ebaySnap.image_urls.ordered.length, 1);

    // 5. Attention Critical auto-resolved during relist execute's d1_only refresh without Sync All
    const attRow = db._raw.prepare("SELECT status FROM attention_items WHERE id = 'att-crit-1'").get();
    assert.equal(attRow.status, 'resolved');
  });

  it('Gap 4 (Adjustment 4): returns new_ebay_listing_id in 500 error payload if D1 batch fails after publishOffer succeeds', async () => {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: '426196245011',
            sku: 'OP-260701-2QXN',
            marketplaceId: 'EBAY_US',
            format: 'FIXED_PRICE',
            status: 'ENDED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '49.99', currency: 'USD' } },
            listing: { listingId: '336679170464', listingStatus: 'ENDED' }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/inventory_item/OP-260701-2QXN')) {
        return new Response(JSON.stringify({
          sku: 'OP-260701-2QXN',
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011/publish') && init.method === 'POST') {
        return new Response(JSON.stringify({ listingId: '336999888778' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    };

    const prevRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'preview', dry_run: true })
    }), env);
    const { preview_token } = await prevRes.json();

    db.batch = async () => {
      throw new Error('Simulated D1 batch failure');
    };

    const execRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'execute', preview_token })
    }), env);
    assert.equal(execRes.status, 500);
    const errBody = await execRes.json();
    assert.equal(errBody.code, 'D1_PERSIST_FAILED_AFTER_PUBLISH');
    assert.equal(errBody.new_ebay_listing_id, '336999888778');
  });

  it('Gap 5: POST /v1/sync/all + 30m cron advance all 4 freshness timestamps under 50 subrequests while logged out', async () => {
    db._raw.prepare(`
      INSERT INTO outpost_sync_settings (user_id, ebay_auto_sync, ebay_sync_interval_m)
      VALUES (?, 1, 30)
    `).run(TEST_USER_ID);
    db._raw.prepare(`
      UPDATE auction_items SET status = 'Listed', listing_status = 'Active', quantity = 1 WHERE id = 'item-2qxn'
    `).run();

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/inventory_item?')) {
        return new Response(JSON.stringify({
          inventoryItems: [{
            sku: 'OP-260701-2QXN',
            condition: 'USED_EXCELLENT',
            product: { title: 'Active Item' },
            availability: { shipToLocationAvailability: { quantity: 1 } }
          }],
          total: 1
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=OP-260701-2QXN')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: '426196245011',
            sku: 'OP-260701-2QXN',
            marketplaceId: 'EBAY_US',
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '49.99', currency: 'USD' } },
            listing: { listingId: '336679170464', listingStatus: 'ACTIVE' }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({ transactions: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({
          availableFunds: { value: '0.00', currency: 'USD' },
          processingFunds: { value: '0.00', currency: 'USD' },
          fundsOnHold: { value: '0.00', currency: 'USD' },
          totalFunds: { value: '0.00', currency: 'USD' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/post-order/v2/return/search')) {
        return new Response(JSON.stringify({ members: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/analytics/v1/traffic_report')) {
        return new Response(JSON.stringify({ records: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const syncAllRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sync/all', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), env);
    assert.equal(syncAllRes.status, 200);
    const syncBody = await syncAllRes.json();
    assert.equal(syncBody.success, true);
    assert.ok(syncBody.total_subrequests < 50, `Expected < 50 subrequests, got ${syncBody.total_subrequests}`);
    assert.equal(syncBody.steps.operations_pull.skipped_partial_window, 0);
    assert.ok(Array.isArray(syncBody.steps.operations_pull.skipped_partial_window_orders));
    assert.ok(syncBody.steps.operations_pull.pillar_status?.finances_transactions);
    assert.ok(syncBody.freshness.last_listing_pull_at);
    assert.ok(syncBody.freshness.last_operations_pull_at);
    assert.ok(syncBody.freshness.last_reconcile_at);
    assert.ok(syncBody.freshness.last_attention_run_at);

    // Simulate logged-out 30-minute cron tick 1 & tick 2 (40m later)
    db._raw.prepare(
      "UPDATE outpost_sync_settings SET last_ebay_sync_at = datetime('now', '-40 minutes') WHERE user_id = ?"
    ).run(TEST_USER_ID);
    await worker.scheduled({ cron: '*/30 * * * *', scheduledTime: Date.now() }, env, {});

    const settingsRow = db._raw.prepare('SELECT * FROM outpost_sync_settings WHERE user_id = ?').get(TEST_USER_ID);
    assert.ok(settingsRow.last_ebay_sync_at);
    assert.ok(settingsRow.last_operations_sync_at);
    assert.ok(settingsRow.last_reconcile_at);
    assert.ok(settingsRow.last_attention_run_at);
    assert.ok(settingsRow.last_sync_all_at);
  });

  it('Fix 1 (errorId 25006): proactively strips shippingCostOverrides before publishOffer and audits change', async () => {
    let putOfferBody = null;
    let publishCalled = 0;

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: '426196245011',
            sku: 'OP-260701-2QXN',
            marketplaceId: 'EBAY_US',
            format: 'FIXED_PRICE',
            status: 'ENDED',
            availableQuantity: 1,
            listingDescription: 'Original item description',
            pricingSummary: { price: { value: '49.99', currency: 'USD' } },
            listingPolicies: {
              fulfillmentPolicyId: 'ful-111',
              paymentPolicyId: 'pay-222',
              returnPolicyId: 'ret-333',
              shippingCostOverrides: [
                { priority: 1, shippingCostType: 'FLAT_RATE', shippingServiceType: 'DOMESTIC', surcharge: { value: '5.00', currency: 'USD' } }
              ]
            },
            listing: { listingId: '336679170464', listingStatus: 'ENDED' }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/inventory_item/OP-260701-2QXN')) {
        return new Response(JSON.stringify({
          sku: 'OP-260701-2QXN',
          condition: 'USED_EXCELLENT',
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011') && init.method === 'PUT') {
        putOfferBody = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011/publish') && init.method === 'POST') {
        publishCalled++;
        return new Response(JSON.stringify({ listingId: '336999111222' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    };

    const prevRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'preview', dry_run: true })
    }), env);
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.will_strip_shipping_cost_overrides, true);
    assert.ok(prevBody.warnings.some(w => w.includes('shippingCostOverrides')));
    assert.ok(prevBody.diff.some(d => d.field === 'listingPolicies.shippingCostOverrides'));

    const execRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'execute',
        preview_token: prevBody.preview_token,
        idempotency_key: 'rel-25006-strip-1'
      })
    }), env);
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();
    assert.equal(execBody.shipping_cost_overrides_stripped, true);
    assert.equal(execBody.retried_after_25006, false);
    assert.equal(execBody.ebay_listing_id, '336999111222');
    assert.equal(execBody.ebay_offer_id, '426196245011');
    assert.equal(execBody.sku, 'OP-260701-2QXN');
    assert.equal(publishCalled, 1);

    assert.ok(putOfferBody);
    assert.equal(putOfferBody.listingPolicies.shippingCostOverrides, undefined);
    assert.equal(putOfferBody.listingPolicies.fulfillmentPolicyId, 'ful-111');
    assert.equal(putOfferBody.listingPolicies.paymentPolicyId, 'pay-222');
    assert.equal(putOfferBody.listingPolicies.returnPolicyId, 'ret-333');
    assert.equal(putOfferBody.sku, undefined);
    assert.equal(putOfferBody.listingDescription, 'Original item description');

    const auditRow = db._raw.prepare(
      "SELECT changes_json, ebay_inventory_sku, ebay_offer_id FROM sync_audit WHERE user_id = ? AND operation = 'relist_on_ebay' AND phase = 'outcome' ORDER BY rowid DESC LIMIT 1"
    ).get(TEST_USER_ID);
    assert.ok(auditRow);
    assert.equal(auditRow.ebay_inventory_sku, 'OP-260701-2QXN');
    assert.equal(auditRow.ebay_offer_id, '426196245011');
    const changes = JSON.parse(auditRow.changes_json);
    assert.ok(changes.some(c => c.field === 'listingPolicies.shippingCostOverrides' && c.after === null));
  });

  it('Fix 1 (errorId 25006 retry): retries publishOffer once after stripping overrides and normalizing missing account policies', async () => {
    const putOfferBodies = [];
    let publishCalls = 0;

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({
          offers: [{
            offerId: '426196245011',
            sku: 'OP-260701-2QXN',
            marketplaceId: 'EBAY_US',
            format: 'FIXED_PRICE',
            status: 'ENDED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '49.99', currency: 'USD' } },
            listingPolicies: {
              fulfillmentPolicyId: 'ful-keep-1',
              paymentPolicyId: '',
              returnPolicyId: ''
            },
            listing: { listingId: '336679170464', listingStatus: 'ENDED' }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/inventory_item/OP-260701-2QXN')) {
        return new Response(JSON.stringify({
          sku: 'OP-260701-2QXN',
          availability: { shipToLocationAvailability: { quantity: 1 } }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/account/v1/fulfillment_policy')) {
        return new Response(JSON.stringify({
          fulfillmentPolicies: [{ fulfillmentPolicyId: 'ful-def-9', categoryTypes: [{ default: true }] }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/account/v1/payment_policy')) {
        return new Response(JSON.stringify({
          paymentPolicies: [{ paymentPolicyId: 'pay-def-8', categoryTypes: [{ default: true }] }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/account/v1/return_policy')) {
        return new Response(JSON.stringify({
          returnPolicies: [{ returnPolicyId: 'ret-def-7', categoryTypes: [{ default: true }] }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011') && init.method === 'PUT') {
        putOfferBodies.push(JSON.parse(init.body));
        return new Response(null, { status: 204 });
      }
      if (u.endsWith('/sell/inventory/v1/offer/426196245011/publish') && init.method === 'POST') {
        publishCalls++;
        if (publishCalls === 1) {
          return new Response(JSON.stringify({
            errors: [{ errorId: 25006, message: 'Domestic shipping overrides must cover all services.' }]
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ listingId: '336999333444' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
    };

    const prevRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'preview', dry_run: true })
    }), env);
    assert.equal(prevRes.status, 200);
    const { preview_token } = await prevRes.json();

    const execRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items/item-2qxn/ebay/relist', {
      method: 'POST',
      headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'execute',
        preview_token,
        idempotency_key: 'rel-25006-retry-1'
      })
    }), env);
    assert.equal(execRes.status, 200);
    const execBody = await execRes.json();
    assert.equal(publishCalls, 2);
    assert.equal(execBody.retried_after_25006, true);
    assert.equal(execBody.shipping_cost_overrides_stripped, true);
    assert.equal(execBody.ebay_listing_id, '336999333444');
    assert.equal(execBody.ebay_offer_id, '426196245011');
    assert.equal(execBody.sku, 'OP-260701-2QXN');

    assert.equal(putOfferBodies.length, 1);
    assert.equal(putOfferBodies[0].listingPolicies.fulfillmentPolicyId, 'ful-keep-1');
    assert.equal(putOfferBodies[0].listingPolicies.paymentPolicyId, 'pay-def-8');
    assert.equal(putOfferBodies[0].listingPolicies.returnPolicyId, 'ret-def-7');
    assert.equal(putOfferBodies[0].listingPolicies.shippingCostOverrides, undefined);

    const auditRow = db._raw.prepare(
      "SELECT changes_json, ebay_inventory_sku, ebay_offer_id FROM sync_audit WHERE user_id = ? AND operation = 'relist_on_ebay' AND phase = 'outcome' ORDER BY rowid DESC LIMIT 1"
    ).get(TEST_USER_ID);
    assert.ok(auditRow);
    assert.equal(auditRow.ebay_inventory_sku, 'OP-260701-2QXN');
    assert.equal(auditRow.ebay_offer_id, '426196245011');
    const changes = JSON.parse(auditRow.changes_json);
    assert.ok(changes.some(c => c.field === 'publish_retry_25006' && c.after === true));
  });
});
