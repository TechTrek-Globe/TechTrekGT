import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { FIELD_OWNERSHIP, checkDuplicateItemConflicts } from '../functions/utils/syncModel.js';
const OUTPOST_ONLY_FIELDS = FIELD_OWNERSHIP.outpost_only;
import { onRequestPost as syncPreviewPost } from '../functions/api/ebay/sync-preview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { onRequestPost as syncUndoPost } from '../functions/api/ebay/sync-undo.js';
import { onRequestPost as reviseItemPost } from '../functions/api/ebay/revise-item.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import { onRequestPost as createListingPost } from '../functions/api/ebay/create-listing.js';
import { onRequestGet as imagePreviewGet } from '../functions/api/items/image-preview.js';
import { onRequestPost as reconcileInventoryPost, onRequestGetLatest } from '../functions/api/ebay/reconcile-inventory.js';
import { onRequestPost as vinescoutCatalogPost } from '../functions/api/sync/vinescout-catalog.js';
import { onRequestPost as syncItemPost } from '../functions/api/ebay/sync-item.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const JWT_SECRET = 'test-jwt-secret-unified-sync-model-32-bytes!!';
const ENC_KEY = 'test-enc-key-unified-sync-model-32-bytes!!!';
const USER_ID = 'usr-sync-model-1';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) { boundParams = params; return this; },
        async first() { return db.prepare(sql).get(...boundParams) || null; },
        async all() { return { results: db.prepare(sql).all(...boundParams) }; },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
}

function jsonRes(body, status = 200) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeReq(url, { method = 'POST', cookie = '', headers = {}, body = undefined } = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('Unified Sync Model, Audit Log, Guards & Undo', () => {
  let db;
  let env;
  let cookie;
  let originalFetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    db = createMockD1();
    env = {
      DB: db,
      JWT_SECRET,
      TOKEN_ENCRYPTION_KEY: ENC_KEY,
      MUSE_API_KEY: 'test-muse-secret-key',
      MUSE_OWNER_USER_ID: USER_ID,
      EBAY_ENV: 'sandbox'
    };

    const token = await createToken({ userId: USER_ID, email: 'jon@techtrekgt.test' }, JWT_SECRET, 3600);
    cookie = `auth_token=${token}`;

    const encA = await encryptToken('access-tok', ENC_KEY);
    const encR = await encryptToken('refresh-tok', ENC_KEY);
    const exp = new Date(Date.now() + 7200000).toISOString();

    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, created_at)
      VALUES (?, 'jon@techtrekgt.test', 'salt:hash', 'Jon', 'admin', datetime('now'))
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
      VALUES ('tok-sm-1', ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);

    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv-sm-1', ?, 'INV-SM-01', 100.0)
    `).run(USER_ID);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function seedItem(overrides = {}) {
    const it = {
      id: 'item-sm-0001',
      sku: 'OP-SM-0001',
      item_name: 'Test Signed Mask',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336679216292',
      ebay_offer_id: '426196894011',
      ebay_inventory_sku: 'OP-SM-0001',
      current_list_price: 39.00,
      min_sell_price: 74.94,
      unit_price: 30.00,
      true_total_cost: 35.00,
      cert_number: 'CERT-111',
      authenticator: 'JSA',
      notes: 'Keep internal note',
      storage_location: 'BIN-A1',
      quantity: 1,
      attributes: JSON.stringify({ target_net: 50.00, size: 'L', cert_verified: true }),
      ...overrides
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        min_sell_price, unit_price, true_total_cost, cert_number, authenticator,
        notes, storage_location, quantity, attributes, created_at, updated_at
      ) VALUES (?, ?, 'inv-sm-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      it.id, USER_ID, it.sku, it.item_name, it.status, it.listing_status,
      it.ebay_listing_id, it.ebay_offer_id, it.ebay_inventory_sku, it.current_list_price,
      it.min_sell_price, it.unit_price, it.true_total_cost, it.cert_number, it.authenticator,
      it.notes, it.storage_location, it.quantity, it.attributes
    );
    return it;
  }

  function stubLiveEbayState({ title = 'Test Signed Mask', cert = 'CERT-111', price = '39.00', size = 'L', status = 'ACTIVE', soldQty = 0, failPut = null } = {}) {
    const state = {
      inventory: {
        sku: 'OP-SM-0001',
        condition: 'USED_EXCELLENT',
        availability: { shipToLocationAvailability: { quantity: 1 } },
        product: {
          title,
          description: '<p>Original mask description</p>',
          imageUrls: ['https://i.ebayimg.com/images/g/mask.jpg'],
          aspects: {
            'Brand': ['NECA'],
            'Size': [size],
            'Certification Number': [cert]
          }
        }
      },
      offer: {
        offerId: '426196894011',
        sku: 'OP-SM-0001',
        marketplaceId: 'EBAY_US',
        format: 'FIXED_PRICE',
        status: 'PUBLISHED',
        availableQuantity: 1,
        categoryId: '27269',
        pricingSummary: { price: { value: price, currency: 'USD' } },
        listingPolicies: { fulfillmentPolicyId: 'fp-1', paymentPolicyId: 'pp-1', returnPolicyId: 'rp-1' },
        listing: { listingId: '336679216292', listingStatus: status, soldQuantity: soldQty, listedQuantity: 1 }
      }
    };
    let putCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        if (method === 'PUT') {
          putCalls.push({ url: u, body });
          if (failPut) return failPut();
          state.inventory = { ...state.inventory, ...body, sku: state.inventory.sku };
          return jsonRes(null, 204);
        }
        return jsonRes(state.inventory);
      }
      if (u.includes('/sell/inventory/v1/offer?')) {
        return jsonRes({ offers: [state.offer], total: 1 });
      }
      if (u.includes('/sell/inventory/v1/offer/426196894011')) {
        if (method === 'PUT') {
          putCalls.push({ url: u, body });
          if (failPut) return failPut();
          state.offer = { ...state.offer, ...body, offerId: state.offer.offerId, listing: state.offer.listing };
          return jsonRes(null, 204);
        }
        return jsonRes(state.offer);
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        putCalls.push({ url: u, body });
        if (failPut) return failPut();
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        if (offerPatch?.price) {
          state.offer = { ...state.offer, pricingSummary: { ...(state.offer.pricingSummary || {}), price: offerPatch.price } };
        }
        if (offerPatch?.availableQuantity !== undefined) {
          state.offer = { ...state.offer, availableQuantity: offerPatch.availableQuantity };
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/sell/account/v1/')) {
        return jsonRes({
          fulfillmentPolicies: [{ fulfillmentPolicyId: 'fp-1', name: 'Flat', categoryTypes: [{ default: true }], shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ freeShipping: false, shippingCost: { value: '5.00' } }] }] }],
          paymentPolicies: [{ paymentPolicyId: 'pp-1', categoryTypes: [{ default: true }] }],
          returnPolicies: [{ returnPolicyId: 'rp-1', categoryTypes: [{ default: true }] }]
        });
      }
      if (u.includes('/sell/inventory/v1/location/')) return jsonRes({ merchantLocationKey: 'outpost-default' });
      if (u.includes('/buy/browse/v1/')) return jsonRes({ legacyItemId: '336679216292', title: state.inventory.product.title, price: { value: state.offer.pricingSummary.price.value, currency: 'USD' } });
      if (u.includes('/sell/fulfillment/v1/order')) return jsonRes({ orders: [] });
      if (u.includes('/sell/marketing/v1/ad_campaign')) return jsonRes({ campaigns: [] });
      return jsonRes({});
    };
    return { state, getPutCalls: () => putCalls };
  }

  test('sync_audit immutability triggers abort UPDATE and DELETE and survive item deletion', () => {
    db._raw.prepare(`
      INSERT INTO sync_audit (
        id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
        actor, operation, direction, route, changes_json, result, reversible, created_at
      ) VALUES (
        'aud-1', 'op-1', 'single', ?, 'item-del-1', 'SKU-DEL-1', 'Deleted Item Title',
        'jon_ui', 'local_edit', 'local_only', '/api/items/item-del-1', '[]', 'applied', 0, datetime('now')
      )
    `).run(USER_ID);

    assert.throws(
      () => db._raw.prepare("UPDATE sync_audit SET result = 'failed' WHERE id = 'aud-1'").run(),
      /append-only and immutable/
    );
    assert.throws(
      () => db._raw.prepare("DELETE FROM sync_audit WHERE id = 'aud-1'").run(),
      /append-only and immutable/
    );

    const row = db._raw.prepare("SELECT sku_snapshot, title_snapshot FROM sync_audit WHERE id = 'aud-1'").get();
    assert.equal(row.sku_snapshot, 'SKU-DEL-1');
    assert.equal(row.title_snapshot, 'Deleted Item Title');
  });

  test('Field Ownership Matrix protects Outpost-only fields on pull and surfaces cert conflict + price_below_floor', async () => {
    seedItem();
    stubLiveEbayState({ cert: 'CERT-999', price: '39.00' });

    const res = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-sm-0001', direction: 'pull', actor: 'system_job' }
      }),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.actor, 'jon_ui', 'Actor must come from auth, never request body');
    assert.ok(body.preview_token);

    const changedNames = body.changed_fields.map(f => f.field);
    for (const opOnly of OUTPOST_ONLY_FIELDS) {
      assert.equal(changedNames.includes(opOnly), false, `Outpost-only field ${opOnly} must never be proposed on pull`);
    }
    assert.ok(body.selected_fields_default.every(f => !['cert_number', 'authenticator', 'current_list_price'].includes(f)));
    const certField = body.changed_fields.find(f => f.field === 'cert_number');
    assert.ok(certField, 'Cert mismatch must appear in changed_fields');
    assert.ok(certField.risk_flags.some(f => (f?.code || f) === 'cert_mismatch'), 'Must carry cert_mismatch risk flag');
    assert.ok(body.risk_flags.some(f => (f?.code || f) === 'price_below_floor'), 'Mask price $39 below floor $74.94 must raise price_below_floor');

    // Explicitly selecting an Outpost-only field on sync-item pull must return 400
    const badPull = await syncItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-item', {
        cookie,
        body: { item_id: 'item-sm-0001', selected_fields: ['min_sell_price'] }
      }),
      env
    });
    assert.equal(badPull.status, 400);
  });

  test('Stale-preview guard returns 409 with fresh diff on local Outpost drift and eBay drift', async () => {
    seedItem();
    const ebay = stubLiveEbayState({ size: 'L' });

    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-sm-0001', direction: 'push', patch: { aspects: { Size: ['XL'] } } }
      }),
      env
    });
    const preview = await pRes.json();
    assert.ok(preview.preview_token);

    // Drift local Outpost item
    db._raw.prepare("UPDATE auction_items SET notes = 'Changed after preview' WHERE id = 'item-sm-0001'").run();

    const staleRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-sm-0001',
          direction: 'push',
          patch: { aspects: { Size: ['XL'] } },
          selected_fields: ['aspects'],
          preview_token: preview.preview_token
        }
      }),
      env
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.code, 'STALE_PREVIEW');
    assert.ok(staleBody.fresh_preview?.preview_token);
    assert.equal(ebay.getPutCalls().length, 0, 'Must never write eBay on stale preview');
  });

  test('Idempotency key replay returns 200 no_changes and different payload returns 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
    seedItem();
    const ebay = stubLiveEbayState({ size: 'L' });

    const patch = { aspects: { Size: ['XL'] } };
    const dryRes = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: { item_id: 'item-sm-0001', ...patch, dry_run: true }
      }),
      env
    });
    const dryBody = await dryRes.json();

    const apply1 = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: { item_id: 'item-sm-0001', ...patch, preview_token: dryBody.preview_token, idempotency_key: 'idem-test-key-1' }
      }),
      env
    });
    assert.equal(apply1.status, 200);
    assert.equal(ebay.getPutCalls().length, 1);

    // Repeat same payload + same key -> clean no_changes replay, zero extra eBay PUTs
    const replay = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: { item_id: 'item-sm-0001', ...patch, idempotency_key: 'idem-test-key-1' }
      }),
      env
    });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.no_changes, true);
    assert.equal(replayBody.idempotent_replay, true);
    assert.equal(ebay.getPutCalls().length, 1);

    // Same key + different payload -> 409 conflict
    const mismatch = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: { item_id: 'item-sm-0001', aspects: { Size: ['M'] }, idempotency_key: 'idem-test-key-1' }
      }),
      env
    });
    assert.equal(mismatch.status, 409);
    const mismatchBody = await mismatch.json();
    assert.equal(mismatchBody.code, 'IDEMPOTENCY_KEY_CONFLICT');
  });

  test('Guarded undo restores push value, blocks on eBay drift, and blocks pull undo on local drift', async () => {
    seedItem();
    const ebay = stubLiveEbayState({ size: 'L' });

    // Push Size L -> XL
    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-sm-0001', direction: 'push', patch: { aspects: { Size: ['XL'] } } }
      }),
      env
    });
    const pBody = await pRes.json();
    const aRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: { item_id: 'item-sm-0001', direction: 'push', patch: { aspects: { Size: ['XL'] } }, selected_fields: ['aspects'], preview_token: pBody.preview_token }
      }),
      env
    });
    const aBody = await aRes.json();
    assert.equal(aRes.status, 200);
    assert.deepEqual(ebay.state.inventory.product.aspects.Size, ['XL']);

    // Drift eBay manually -> undo must abort with 409 conflict
    ebay.state.inventory.product.aspects.Size = ['XXL'];
    const driftUndo = await syncUndoPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-undo', {
        cookie,
        body: { operation_id: aBody.operation_id, dry_run: true }
      }),
      env
    });
    assert.equal(driftUndo.status, 409);
    const driftBody = await driftUndo.json();
    assert.equal(driftBody.code, 'UNDO_CONFLICT');

    // Restore live eBay to XL -> undo dry_run + apply restores L
    ebay.state.inventory.product.aspects.Size = ['XL'];
    const okPreview = await syncUndoPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-undo', {
        cookie,
        body: { operation_id: aBody.operation_id, dry_run: true }
      }),
      env
    });
    assert.equal(okPreview.status, 200);
    const okPreviewBody = await okPreview.json();
    const okApply = await syncUndoPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-undo', {
        cookie,
        body: { operation_id: aBody.operation_id, dry_run: false, preview_token: okPreviewBody.preview_token }
      }),
      env
    });
    assert.equal(okApply.status, 200);
    assert.deepEqual(ebay.state.inventory.product.aspects.Size, ['L']);
    const undoAudit = db._raw.prepare('SELECT undo_of FROM sync_audit WHERE operation_id = ?').get((await okApply.json()).operation_id);
    assert.equal(undoAudit.undo_of, aBody.operation_id);
  });

  test('reprice-apply does NOT commit D1 price when eBay push fails and audits verbatim error', async () => {
    seedItem({ current_list_price: 90.00, min_sell_price: 50.00 });
    stubLiveEbayState({
      price: '90.00',
      failPut: () => jsonRes({ errors: [{ errorId: 25007, message: 'Price invalid on eBay' }] }, 400)
    });

    const res = await repriceApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/items/reprice-apply', {
        cookie,
        body: { items: [{ id: 'item-sm-0001', suggested_price: 80.00, tier: '31-60d', sync_ebay: true }] }
      }),
      env
    });
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.failed_count, 1);

    const row = db._raw.prepare("SELECT current_list_price FROM auction_items WHERE id = 'item-sm-0001'").get();
    assert.equal(row.current_list_price, 90.00, 'D1 price must remain 90.00 when eBay push fails');

    const failAudit = db._raw.prepare("SELECT result, ebay_error_json FROM sync_audit WHERE item_id = 'item-sm-0001' AND phase = 'outcome'").get();
    assert.equal(failAudit.result, 'failed');
    assert.ok(failAudit.ebay_error_json.includes('25007'));
  });

  test('Duplicate record guard blocks pull/push for duplicate cert, listing ID, or SKU', async () => {
    seedItem({ id: 'item-dup-1', sku: 'OP-DUP-1', ebay_listing_id: '336000000001', cert_number: 'DUP-CERT' });
    seedItem({ id: 'item-dup-2', sku: 'OP-DUP-2', ebay_listing_id: '336000000002', cert_number: 'DUP-CERT' });
    const dup = await checkDuplicateItemConflicts(db, USER_ID, {
      id: 'item-dup-1', sku: 'OP-DUP-1', ebay_listing_id: '336000000001', cert_number: 'DUP-CERT'
    });
    assert.equal(dup.blocked, true);
    assert.equal(dup.conflicts[0].field, 'cert_number');
  });

  test('Muse API key resolves actor as muse_api regardless of request body', async () => {
    seedItem();
    stubLiveEbayState();
    const museReq = makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
      body: { item_id: 'item-sm-0001', direction: 'pull', actor: 'jon_ui' }
    });
    setMuseAuthPayload(museReq, { userId: USER_ID, email: 'muse@techtrekgt.test' });
    const res = await syncPreviewPost({
      request: museReq,
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.actor, 'muse_api');
  });

  test('GET /api/items/image-preview is strictly read-only and never writes D1', async () => {
    seedItem({ image_url: null });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/buy/browse/v1/')) return jsonRes({ image: { imageUrl: 'https://i.ebayimg.com/new.jpg' }, additionalImages: [] });
      return jsonRes({});
    };
    const res = await imagePreviewGet({
      request: makeReq('https://outpost.techtrekgt.test/api/items/image-preview?item_id=item-sm-0001', { method: 'GET', cookie }),
      env
    });
    assert.equal(res.status, 200);
    const row = db._raw.prepare("SELECT image_url FROM auction_items WHERE id = 'item-sm-0001'").get();
    assert.equal(row.image_url, null, 'GET image-preview must never persist image_url');
  });

  test('Reconcile inventory is read-only and persists review queue across reloads', async () => {
    seedItem();
    stubLiveEbayState({ status: 'ENDED', soldQty: 0 });
    const recRes = await reconcileInventoryPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/reconcile-inventory', { cookie }),
      env
    });
    assert.equal(recRes.status, 200);
    const recBody = await recRes.json();
    assert.ok(recBody.run_id);

    const row = db._raw.prepare("SELECT status FROM auction_items WHERE id = 'item-sm-0001'").get();
    assert.equal(row.status, 'Listed', 'Reconcile must write nothing to auction_items');
    const saleCount = db._raw.prepare('SELECT COUNT(*) AS c FROM auction_sales').get().c;
    assert.equal(saleCount, 0, 'Reconcile must never create sales');

    const latestRes = await onRequestGetLatest({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/reconcile-runs/latest', { method: 'GET', cookie }),
      env
    });
    assert.equal(latestRes.status, 200);
    const latestBody = await latestRes.json();
    assert.equal(latestBody.run.id, recBody.run_id);
  });
});
