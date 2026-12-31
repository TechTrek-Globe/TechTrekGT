import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import {
  canonicalizeSyncFieldName,
  canonicalizeSelectedFields
} from '../functions/utils/syncModel.js';
import { onRequestPost as syncPreviewPost } from '../functions/api/ebay/sync-preview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { onRequestPost as reviseItemPost } from '../functions/api/ebay/revise-item.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const JWT_SECRET = 'test-jwt-secret-token-parity-32-bytes-ok!!!';
const ENC_KEY = 'test-enc-key-token-parity-32-bytes-ok!!!!!';
const USER_ID = 'usr-parity-1';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

const ITEM_ID = 'item-f9989806-0f74-4871-8c06-5e7ead236e1f';
const SKU = 'OP-260727-RPX6';
const LISTING_ID = '336816268836';
const OFFER_ID = '426196894099';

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

function makeReq(url, { cookie = '', body = undefined } = {}) {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('sync-preview / sync-apply / revise-item preview_token parity', () => {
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
      VALUES ('tok-p-1', ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);

    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv-p-1', ?, 'INV-P-01', 100.0)
    `).run(USER_ID);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function seedItem(attrsOverrides = {}, itemOverrides = {}) {
    const attrs = {
      ebay_title: 'Signed Baseball JSA COA',
      ebay_description: '<div><p>Updated description with &amp; details.</p></div>',
      ebay_aspects: {
        Brand: ['Rawlings'],
        'Player/Athlete': ['Chipper Jones'],
        Features: ['Authenticated', 'Signed']
      },
      category_id: '27269',
      ...attrsOverrides
    };
    const it = {
      id: ITEM_ID,
      sku: SKU,
      item_name: 'Signed Baseball',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: LISTING_ID,
      ebay_offer_id: OFFER_ID,
      ebay_inventory_sku: SKU,
      current_list_price: 55.00,
      min_sell_price: 30.00,
      unit_price: 20.00,
      true_total_cost: 22.00,
      quantity: 1,
      attributes: JSON.stringify(attrs),
      ...itemOverrides
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        min_sell_price, unit_price, true_total_cost, quantity, attributes, created_at, updated_at
      ) VALUES (?, ?, 'inv-p-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      it.id, USER_ID, it.sku, it.item_name, it.status, it.listing_status,
      it.ebay_listing_id, it.ebay_offer_id, it.ebay_inventory_sku, it.current_list_price,
      it.min_sell_price, it.unit_price, it.true_total_cost, it.quantity, it.attributes
    );
    return attrs;
  }

  function stubLiveEbay({
    title = 'Signed Baseball JSA COA',
    description = '<div><p>Old live description.</p></div>',
    aspects = { Brand: ['Rawlings'], 'Player/Athlete': ['Chipper Jones'], Features: ['Signed'] },
    price = '45.00'
  } = {}) {
    const state = {
      inventory: {
        sku: SKU,
        condition: 'USED_EXCELLENT',
        availability: { shipToLocationAvailability: { quantity: 1 } },
        product: {
          title,
          description,
          imageUrls: ['https://i.ebayimg.com/images/g/ball.jpg'],
          aspects
        }
      },
      offer: {
        offerId: OFFER_ID,
        sku: SKU,
        marketplaceId: 'EBAY_US',
        format: 'FIXED_PRICE',
        status: 'PUBLISHED',
        availableQuantity: 1,
        categoryId: '27269',
        listingDescription: description,
        pricingSummary: { price: { value: price, currency: 'USD' } },
        listingPolicies: { fulfillmentPolicyId: 'fp-1', paymentPolicyId: 'pp-1', returnPolicyId: 'rp-1' },
        listing: { listingId: LISTING_ID, listingStatus: 'ACTIVE', soldQuantity: 0, listedQuantity: 1 }
      }
    };
    const putCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        if (method === 'PUT') {
          putCalls.push({ kind: 'inventory', url: u, body });
          state.inventory = { ...state.inventory, ...body, sku: state.inventory.sku };
          return jsonRes(null, 204);
        }
        return jsonRes(state.inventory);
      }
      if (u.includes('/sell/inventory/v1/offer?')) {
        return jsonRes({ offers: [state.offer], total: 1 });
      }
      if (u.includes(`/sell/inventory/v1/offer/${OFFER_ID}`)) {
        if (method === 'PUT') {
          putCalls.push({ kind: 'offer', url: u, body });
          state.offer = { ...state.offer, ...body, offerId: state.offer.offerId, listing: state.offer.listing };
          return jsonRes(null, 204);
        }
        return jsonRes(state.offer);
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        putCalls.push({ kind: 'bulk_price_qty', url: u, body });
        if (offerPatch?.price) {
          state.offer = { ...state.offer, pricingSummary: { ...(state.offer.pricingSummary || {}), price: offerPatch.price } };
        }
        if (offerPatch?.availableQuantity !== undefined) {
          state.offer = { ...state.offer, availableQuantity: offerPatch.availableQuantity };
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/buy/browse/v1/')) {
        return jsonRes({
          legacyItemId: LISTING_ID,
          title: state.inventory.product.title,
          price: { value: state.offer.pricingSummary.price.value, currency: 'USD' }
        });
      }
      return jsonRes({});
    };
    return { state, putCalls };
  }

  test('field alias canonicalization maps ebay_* aliases consistently', () => {
    assert.equal(canonicalizeSyncFieldName('ebay_description'), 'description');
    assert.equal(canonicalizeSyncFieldName('description'), 'description');
    assert.equal(canonicalizeSyncFieldName('ebay_aspects'), 'aspects');
    assert.equal(canonicalizeSyncFieldName('aspects'), 'aspects');
    assert.equal(canonicalizeSyncFieldName('ebay_title'), 'title');
    assert.equal(canonicalizeSyncFieldName('price'), 'current_list_price');
    assert.deepEqual(
      canonicalizeSelectedFields(['ebay_description', 'aspects', 'ebay_aspects', 'description']),
      ['aspects', 'description']
    );
    assert.equal(canonicalizeSelectedFields(null), null);
  });

  test('Check 1: description-only push (preview -> apply with no patch) returns HTTP 200 and writes sync_audit', async () => {
    seedItem();
    const ebay = stubLiveEbay();

    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['description'] }
      }),
      env
    });
    assert.equal(pRes.status, 200);
    const preview = await pRes.json();
    assert.ok(preview.preview_token);

    const aRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description'],
          preview_token: preview.preview_token
        }
      }),
      env
    });
    assert.equal(aRes.status, 200);
    const applied = await aRes.json();
    assert.equal(applied.success, true);
    assert.deepEqual(applied.changed, ['description']);
    assert.equal(ebay.putCalls.length, 2, 'Expected inventory + offer PUTs for description');
    assert.equal(ebay.state.offer.listingDescription, '<div><p>Updated description with &amp; details.</p></div>');

    const auditRows = db._raw.prepare(
      'SELECT phase, result, direction FROM sync_audit WHERE operation_id = ? ORDER BY phase'
    ).all(applied.operation_id);
    assert.equal(auditRows.length, 2);
    assert.equal(auditRows[0].phase, 'intent');
    assert.equal(auditRows[1].phase, 'outcome');
    assert.equal(auditRows[1].result, 'applied');
  });

  test('Check 2: aspects-only push succeeds and ignores aspect key/value reordering on live eBay', async () => {
    seedItem();
    const ebay = stubLiveEbay({
      aspects: { 'Player/Athlete': ['Chipper Jones'], Brand: ['Rawlings'], Features: ['Signed'] }
    });

    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['aspects'] }
      }),
      env
    });
    assert.equal(pRes.status, 200);
    const preview = await pRes.json();

    // Reorder live eBay aspect keys before apply: must NOT trigger false 409
    ebay.state.inventory.product.aspects = {
      Features: ['Signed'],
      Brand: ['Rawlings'],
      'Player/Athlete': ['Chipper Jones']
    };

    const aRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['aspects'],
          preview_token: preview.preview_token
        }
      }),
      env
    });
    assert.equal(aRes.status, 200);
    const applied = await aRes.json();
    assert.deepEqual(applied.changed, ['aspects']);
    assert.deepEqual(ebay.state.inventory.product.aspects.Features, ['Authenticated', 'Signed']);

    const stored = JSON.parse(db._raw.prepare('SELECT attributes FROM auction_items WHERE id = ?').get(ITEM_ID).attributes);
    assert.deepEqual(stored.ebay_aspects.Features, ['Authenticated', 'Signed']);
  });

  test('Check 3: description + aspects works with ebay_description/ebay_aspects and description/aspects interchangeably', async () => {
    seedItem();
    const ebay = stubLiveEbay();

    // 3a: alias on preview, alias on apply
    const p1 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['ebay_description', 'ebay_aspects'] }
      }),
      env
    })).json();
    const a1Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['ebay_description', 'ebay_aspects'],
          preview_token: p1.preview_token
        }
      }),
      env
    });
    assert.equal(a1Res.status, 200);
    const a1 = await a1Res.json();
    assert.deepEqual(a1.changed.sort(), ['aspects', 'description']);

    // 3b: reset live eBay and test alias on preview -> canonical on apply
    ebay.state.offer.listingDescription = '<p>Reset old</p>';
    ebay.state.inventory.product.description = '<p>Reset old</p>';
    ebay.state.inventory.product.aspects = { Brand: ['Rawlings'], Features: ['Old'] };

    const p2 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['ebay_description', 'ebay_aspects'] }
      }),
      env
    })).json();
    const a2Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description', 'aspects'],
          preview_token: p2.preview_token
        }
      }),
      env
    });
    assert.equal(a2Res.status, 200);

    // 3c: explicit patch with aliases on preview -> canonical on apply
    const p3 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['ebay_description', 'ebay_aspects'],
          patch: {
            ebay_description: '<p>Explicit patch desc</p>',
            ebay_aspects: { Features: ['Signed', 'Hologram'] }
          }
        }
      }),
      env
    })).json();
    const a3Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description', 'aspects'],
          patch: {
            description: '<p>Explicit patch desc</p>',
            aspects: { Features: ['Hologram', 'Signed'] }
          },
          preview_token: p3.preview_token
        }
      }),
      env
    });
    assert.equal(a3Res.status, 200);

    // 3d: requesting both when one already matches eBay still returns HTTP 200
    const p4 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['description', 'aspects'] }
      }),
      env
    })).json();
    const a4Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description', 'aspects'],
          preview_token: p4.preview_token
        }
      }),
      env
    });
    assert.equal(a4Res.status, 200);
  });

  test('Check 4: Outpost mutation and selected_fields change after preview return 409 naming mismatch component without leaking token', async () => {
    const attrs = seedItem();
    const ebay = stubLiveEbay();

    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['description'] }
      }),
      env
    });
    const preview = await pRes.json();
    const submittedToken = preview.preview_token;

    // 4a: selected_fields mismatch
    const sfRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description', 'aspects'],
          preview_token: submittedToken
        }
      }),
      env
    });
    assert.equal(sfRes.status, 409);
    const sfRaw = await sfRes.text();
    const sfBody = JSON.parse(sfRaw);
    assert.equal(sfBody.code, 'PREVIEW_TOKEN_MISMATCH');
    assert.equal(sfBody.mismatch_component, 'selected_fields');
    assert.match(sfBody.error, /selected_fields/);
    assert.equal(sfRaw.includes(submittedToken), false, 'Must not leak submitted preview_token');
    assert.equal(ebay.putCalls.length, 0);

    // 4b: Outpost item description mutation -> proposed_payload mismatch
    db._raw.prepare('UPDATE auction_items SET attributes = ? WHERE id = ?').run(
      JSON.stringify({ ...attrs, ebay_description: '<p>Mutated after preview</p>' }),
      ITEM_ID
    );
    const mutRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description'],
          preview_token: submittedToken
        }
      }),
      env
    });
    assert.equal(mutRes.status, 409);
    const mutRaw = await mutRes.text();
    const mutBody = JSON.parse(mutRaw);
    assert.equal(mutBody.code, 'PREVIEW_TOKEN_MISMATCH');
    assert.equal(mutBody.mismatch_component, 'proposed_payload');
    assert.match(mutBody.error, /proposed_payload/);
    assert.equal(mutRaw.includes(submittedToken), false, 'Must not leak submitted preview_token');
    assert.equal(ebay.putCalls.length, 0);
  });

  test('Check 5: eBay listing mutation after preview returns 409 naming ebay_snapshot without leaking token', async () => {
    seedItem();
    const ebay = stubLiveEbay();

    const pRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['description'] }
      }),
      env
    });
    const preview = await pRes.json();
    const submittedToken = preview.preview_token;

    // Mutate live eBay description after preview
    ebay.state.offer.listingDescription = '<p>Changed directly on eBay</p>';
    ebay.state.inventory.product.description = '<p>Changed directly on eBay</p>';

    const aRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['description'],
          preview_token: submittedToken
        }
      }),
      env
    });
    assert.equal(aRes.status, 409);
    const raw = await aRes.text();
    const body = JSON.parse(raw);
    assert.equal(body.code, 'STALE_PREVIEW');
    assert.equal(body.mismatch_component, 'ebay_snapshot');
    assert.match(body.error, /ebay_snapshot/);
    assert.equal(raw.includes(submittedToken), false, 'Must not leak submitted preview_token');
    assert.equal(ebay.putCalls.length, 0);
  });

  test('Check 6: current_list_price push (implicit and explicit) returns HTTP 200', async () => {
    seedItem({}, { current_list_price: 55.00 });
    const ebay = stubLiveEbay({ price: '45.00' });

    // Implicit price push
    const p1 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: { item_id: ITEM_ID, direction: 'push', selected_fields: ['current_list_price'] }
      }),
      env
    })).json();
    const a1Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['current_list_price'],
          preview_token: p1.preview_token
        }
      }),
      env
    });
    assert.equal(a1Res.status, 200);
    assert.equal(ebay.state.offer.pricingSummary.price.value, '55.00');

    // Explicit price push
    const p2 = await (await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['current_list_price'],
          patch: { current_list_price: 59.99 }
        }
      }),
      env
    })).json();
    const a2Res = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['current_list_price'],
          patch: { current_list_price: 59.99 },
          preview_token: p2.preview_token
        }
      }),
      env
    });
    assert.equal(a2Res.status, 200);
    assert.equal(ebay.state.offer.pricingSummary.price.value, '59.99');
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(ITEM_ID).current_list_price, 59.99);
  });

  test('Check 7: revise-item dry_run and apply work with canonical and alias field names', async () => {
    seedItem();
    const ebay = stubLiveEbay();

    const dryRes = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: {
          item_id: ITEM_ID,
          ebay_description: '<p>Revised via alias</p>',
          ebay_aspects: { Features: ['Signed', 'Limited'] },
          dry_run: true
        }
      }),
      env
    });
    assert.equal(dryRes.status, 200);
    const dryBody = await dryRes.json();
    assert.equal(dryBody.dry_run, true);
    assert.ok(dryBody.preview_token);
    assert.deepEqual(dryBody.changed.sort(), ['aspects', 'description']);

    const applyRes = await reviseItemPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/revise-item', {
        cookie,
        body: {
          item_id: ITEM_ID,
          description: '<p>Revised via alias</p>',
          aspects: { Features: ['Limited', 'Signed'] },
          preview_token: dryBody.preview_token
        }
      }),
      env
    });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.success, true);
    assert.equal(ebay.state.offer.listingDescription, '<p>Revised via alias</p>');
    assert.deepEqual(ebay.state.inventory.product.aspects.Features, ['Limited', 'Signed']);
  });

  test('Check 8: condition push updates D1 item_condition + baseline and empty subtitle stays omitted', async () => {
    seedItem();
    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        outpost_snapshot_json, ebay_snapshot_json,
        outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES ('snap-p-8', ?, ?, ?, ?, ?, ?, ?, '{}', '{}', 'oh-8', 'eh-8')
    `).run(
      USER_ID,
      ITEM_ID,
      LISTING_ID,
      OFFER_ID,
      SKU,
      JSON.stringify({ condition: 'USED_EXCELLENT' }),
      JSON.stringify({ condition: 'USED_EXCELLENT' })
    );
    const ebay = stubLiveEbay();

    const previewRes = await syncPreviewPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-preview', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['condition'],
          patch: { condition: 'USED_GOOD', subtitle: '' }
        }
      }),
      env
    });
    assert.equal(previewRes.status, 200);
    const previewBody = await previewRes.json();
    assert.ok(previewBody.preview_token);
    assert.ok(previewBody.correlation_id);
    assert.equal(previewBody.changed_fields.some(f => f.field === 'subtitle'), false, 'empty subtitle must be omitted from changed_fields');
    assert.equal(previewBody.changed_fields.some(f => f.field === 'condition'), true, 'condition change must appear in changed_fields');

    const applyRes = await syncApplyPost({
      request: makeReq('https://outpost.techtrekgt.test/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: ITEM_ID,
          direction: 'push',
          selected_fields: ['condition'],
          patch: { condition: 'USED_GOOD' },
          preview_token: previewBody.preview_token
        }
      }),
      env
    });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.success, true);
    assert.ok(applyBody.correlation_id);
    assert.equal(ebay.state.inventory.condition, 'USED_GOOD');
    assert.equal(db._raw.prepare('SELECT item_condition FROM auction_items WHERE id = ?').get(ITEM_ID).item_condition, 'USED_GOOD');
    const snap = db._raw.prepare('SELECT outpost_snapshot_json, ebay_snapshot_json FROM ebay_sync_snapshots WHERE item_id = ?').get(ITEM_ID);
    assert.ok(snap, 'condition sync snapshot baseline must be written');
    assert.equal(JSON.parse(snap.outpost_snapshot_json).condition, 'USED_GOOD');
    assert.equal(JSON.parse(snap.ebay_snapshot_json).condition, 'USED_GOOD');
  });
});
