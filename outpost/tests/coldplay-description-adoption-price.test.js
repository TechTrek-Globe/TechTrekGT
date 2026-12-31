import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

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
import {
  ATTENTION_RULES,
  ACTIONABLE_RULES,
  resolveAttentionTier,
  evaluateAttentionRules
} from '../functions/utils/attentionEngine.js';
import { buildPullPreview, buildPushPreview, buildEbayComparableState } from '../functions/utils/syncPreview.js';
import { computeDescriptionSyncStatus } from '../functions/utils/syncSnapshot.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import { onRequestPost as migrateItemPost } from '../functions/api/ebay/migrate-item.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import {
  EBAY_DESCRIPTION_OMITTED_LABEL,
  getDescriptionSourceCopy,
  getActionableRuleCtaCopy,
  formatStructuredModalError
} from '../src/utils/plainEnglishCopy.js';
import { apiFetch } from '../src/utils/auctionApi.js';

const JWT_SECRET = 'test-coldplay-jwt-secret-0123456789abcdef';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_ID = 'usr-coldplay-test';
const COLDPLAY_ID = 'item-dcc4526e-a5d7-46a8-b776-a8c70ddff6eb';
const COLDPLAY_SKU = 'OP-261116-MGUP';
const COLDPLAY_LISTING_ID = '336925296206';
const COLDPLAY_OFFER_ID = '426254966011';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment';

function jsonRes(body, status = 200) {
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeReq(url, { cookie, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return new Request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {})
  });
}

describe('Coldplay OP-261116-MGUP: Description honesty, adoption visibility & price reliability', () => {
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
      EBAY_CLIENT_ID: 'test-ebay-client-id',
      EBAY_CLIENT_SECRET: 'test-ebay-client-secret',
      EBAY_ENV: 'sandbox'
    };
    const token = await createToken({ userId: USER_ID, email: 'owner@techtrekgt.test' }, JWT_SECRET, 3600);
    cookie = `auth_token=${token}`;

    const encA = await encryptToken('access-tok', ENC_KEY);
    const encR = await encryptToken('refresh-tok', ENC_KEY);
    const exp = new Date(Date.now() + 7200000).toISOString();

    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, created_at)
      VALUES (?, 'owner@techtrekgt.test', 'salt:hash', 'Owner', 'admin', datetime('now'))
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
      VALUES ('tok-cp-1', ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv-cp-1', ?, 'INV-CP-01', 100.0)
    `).run(USER_ID);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function seedColdplay(overrides = {}) {
    const outpostDesc = `<div class="outpost">${'Coldplay Ghost Stories autographed memorabilia details. '.repeat(96)}</div>`;
    const row = {
      id: COLDPLAY_ID,
      sku: COLDPLAY_SKU,
      item_name: 'Coldplay Signed Vinyl Sleeve',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: COLDPLAY_LISTING_ID,
      ebay_offer_id: COLDPLAY_OFFER_ID,
      ebay_inventory_sku: COLDPLAY_SKU,
      current_list_price: 68.95,
      min_sell_price: 64.09,
      unit_price: 45.00,
      true_total_cost: 50.00,
      est_shipping_cost: 5.00,
      platform_flat_fee: 0.40,
      platform_fee_pct: 13.6,
      boost_pct: 0,
      quantity: 1,
      attributes: JSON.stringify({
        ebay_description: outpostDesc,
        image_urls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg'],
        ebay_aspects: { Brand: ['Parlophone'], Artist: ['Coldplay'] }
      }),
      ...overrides
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        min_sell_price, unit_price, true_total_cost, est_shipping_cost,
        platform_flat_fee, platform_fee_pct, boost_pct, quantity, attributes,
        created_at, updated_at
      ) VALUES (?, ?, 'inv-cp-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      row.id, USER_ID, row.sku, row.item_name, row.status, row.listing_status,
      row.ebay_listing_id, row.ebay_offer_id, row.ebay_inventory_sku, row.current_list_price,
      row.min_sell_price, row.unit_price, row.true_total_cost, row.est_shipping_cost,
      row.platform_flat_fee, row.platform_fee_pct, row.boost_pct, row.quantity, row.attributes
    );
    return row;
  }

  it('labels omitted Sell Inventory listingDescription as "Not returned by eBay API" with zero BLANK_OVERWRITE', async () => {
    const item = seedColdplay();
    const liveInv = {
      sku: COLDPLAY_SKU,
      condition: 'USED_EXCELLENT',
      product: { title: 'Coldplay Signed Vinyl Sleeve', imageUrls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg'] }
    };
    const liveOffer = {
      offerId: COLDPLAY_OFFER_ID,
      sku: COLDPLAY_SKU,
      status: 'PUBLISHED',
      availableQuantity: 1,
      pricingSummary: { price: { currency: 'USD', value: '64.09' } },
      listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' }
      // listingDescription intentionally omitted
    };

    const ebayState = buildEbayComparableState(liveInv, liveOffer);
    assert.equal(ebayState._description_omitted, true);
    assert.equal(ebayState._description_source, 'omitted_by_ebay_api');
    assert.equal(ebayState._managed_status, 'partial_detached');

    const pull = await buildPullPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory: liveInv,
      liveOffer
    });
    const descField = pull.fields.find(f => f.field === 'description');
    assert.ok(descField);
    assert.equal(descField.omitted_by_ebay_api, true);
    assert.equal(descField.ebay_display_label, EBAY_DESCRIPTION_OMITTED_LABEL);
    assert.equal(descField.changed, false);
    assert.equal(descField.default_selected, false);
    assert.equal(pull.warnings.some(w => w.code === 'BLANK_OVERWRITE' && w.field === 'description'), false);

    const status = computeDescriptionSyncStatus(item, {
      description: '',
      _meta: { listing_description_present: false, listing_description_source: 'omitted_by_ebay_api', managed_status: 'partial_detached' }
    });
    assert.equal(status.status, 'omitted_by_ebay_api');
    assert.equal(status.ebay_display_label, EBAY_DESCRIPTION_OMITTED_LABEL);
    assert.equal(getDescriptionSourceCopy({ omittedByEbayApi: true }).label, EBAY_DESCRIPTION_OMITTED_LABEL);
  });

  it('suppresses description diff/push on unmanaged listings and gates detached offers behind replacement confirm', async () => {
    const item = seedColdplay({ ebay_offer_id: null });
    const liveInv = { sku: COLDPLAY_SKU, product: { title: 'Coldplay Signed Vinyl Sleeve' } };
    const pushUnmanaged = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory: liveInv,
      liveOffer: null
    });
    const uDesc = pushUnmanaged.fields.find(f => f.field === 'description');
    assert.ok(uDesc);
    assert.equal(uDesc.suppressed, true);
    assert.equal(uDesc.suppression_reason, 'unmanaged_listing');
    assert.equal(uDesc.changed, false);
    assert.equal(uDesc.default_selected, false);
    assert.ok(pushUnmanaged.warnings.some(w => w.code === 'DESCRIPTION_SUPPRESSED_UNMANAGED'));

    const managedDetached = { ...item, ebay_offer_id: COLDPLAY_OFFER_ID };
    const liveOffer = {
      offerId: COLDPLAY_OFFER_ID,
      sku: COLDPLAY_SKU,
      status: 'PUBLISHED',
      availableQuantity: 1,
      pricingSummary: { price: { currency: 'USD', value: '64.09' } },
      listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' }
    };
    const browseDesc = `<p>${'Live buyer description from eBay Browse. '.repeat(28)}</p>`;
    const pushDetachedUnconfirmed = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item: managedDetached,
      liveInventory: liveInv,
      liveOffer,
      browseLiveDescription: browseDesc,
      confirmDescriptionReplacement: false
    });
    const dDesc = pushDetachedUnconfirmed.fields.find(f => f.field === 'description');
    assert.equal(dDesc.requires_replacement_confirm, true);
    assert.equal(dDesc.ebay_source, 'browse_live');
    assert.equal(dDesc.default_selected, false);

    const pushDetachedConfirmed = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item: managedDetached,
      liveInventory: liveInv,
      liveOffer,
      browseLiveDescription: browseDesc,
      confirmDescriptionReplacement: true
    });
    const cDesc = pushDetachedConfirmed.fields.find(f => f.field === 'description');
    assert.equal(cDesc.replacement_confirmed, true);
  });

  it('keeps ATTENTION_RULES at 55, promotes listed_without_ebay_id to actionable with Fix now CTA, and flags partial_detached offers', () => {
    assert.equal(Object.keys(ATTENTION_RULES).length, 55);
    assert.equal(ACTIONABLE_RULES.has(ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID), true);
    assert.equal(resolveAttentionTier(ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID, 'info'), 'actionable');
    assert.equal(getActionableRuleCtaCopy('listed_without_ebay_id'), 'Fix now');

    const detachedItem = seedColdplay();
    const { findings } = evaluateAttentionRules({
      items: [detachedItem],
      syncSnapshots: [{
        item_id: COLDPLAY_ID,
        ebay_snapshot_json: JSON.stringify({
          description: '',
          _meta: { managed_status: 'partial_detached', listing_description_present: false, policies_present: true }
        })
      }],
      mode: 'd1_only'
    });
    const adoptCard = findings.find(f => f.rule === ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID && f.item_id === COLDPLAY_ID);
    assert.ok(adoptCard, 'partial_detached offer should emit actionable adoption card');
    assert.equal(adoptCard.evidence.managed_status, 'partial_detached');
    assert.equal(adoptCard.evidence.adopt_eligible, true);
    assert.equal(adoptCard.evidence.cta_label, 'Fix now');
    assert.equal(adoptCard.evidence.cta_modal, 'adopt_listing_preview');
  });

  it('reprice-apply clamps to 64.09, sends minimal bulk_update_price_quantity, and preserves Outpost price on 25016 with fresh retry token', async () => {
    seedColdplay();
    const calls = [];
    let simulate25016 = false;
    let liveOfferPrice = '68.95';
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      calls.push({ method, url: u, body });
      if (u.includes('/sell/inventory/v1/offer?')) {
        return jsonRes({
          offers: [{
            offerId: COLDPLAY_OFFER_ID,
            sku: COLDPLAY_SKU,
            status: 'PUBLISHED',
            listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' }
          }],
          total: 1
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
        return jsonRes({
          offerId: COLDPLAY_OFFER_ID,
          sku: COLDPLAY_SKU,
          status: 'PUBLISHED',
          listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' },
          pricingSummary: { price: { currency: 'USD', value: liveOfferPrice } }
        });
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        if (simulate25016) {
          return jsonRes({
            responses: [{
              statusCode: 400,
              sku: COLDPLAY_SKU,
              offerId: COLDPLAY_OFFER_ID,
              errors: [{
                errorId: 25016,
                domain: 'API_INVENTORY',
                category: 'Request',
                message: 'The A description is required. value is invalid.',
                parameters: [{ name: '0', value: 'DESCRIPTION' }]
              }]
            }]
          }, 207);
        }
        liveOfferPrice = body?.requests?.[0]?.offers?.[0]?.price?.value || liveOfferPrice;
        return jsonRes({ responses: [{ statusCode: 200, sku: COLDPLAY_SKU, offerId: COLDPLAY_OFFER_ID }] });
      }
      return jsonRes({}, 200);
    };

    // 1. dry_run clamps 55.00 -> 64.09 floor and returns signed preview_token
    const dryRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: { dry_run: true, items: [{ id: COLDPLAY_ID, suggested_price: 55.00, tier: 'comp_guidance' }] }
      }),
      env
    });
    const dryJson = await dryRes.json();
    assert.equal(dryRes.status, 200);
    assert.equal(dryJson.results[0].new_price, 64.09);
    assert.equal(dryJson.results[0].floor_clamped, true);
    assert.ok(dryJson.preview_token);

    // 2. Simulated 25016 rejection keeps Outpost price 68.95 unchanged and surfaces exact error/field + retry_preview_token
    simulate25016 = true;
    const failRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: {
          dry_run: false,
          preview_token: dryJson.preview_token,
          items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
        }
      }),
      env
    });
    const failJson = await failRes.json();
    assert.equal(failJson.success, false);
    assert.equal(failJson.code, 'EBAY_25016');
    assert.equal(failJson.field, 'DESCRIPTION');
    assert.match(failJson.error, /25016/);
    assert.match(failJson.unchanged_note, /68\.95/);
    assert.ok(failJson.retry_preview_token);
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(COLDPLAY_ID).current_list_price, 68.95);

    const formatted = formatStructuredModalError({ data: failJson, message: failJson.error });
    assert.equal(formatted.code, 'eBay Error 25016');
    assert.equal(formatted.field, 'DESCRIPTION');
    assert.match(formatted.reason, /description/i);
    assert.match(formatted.unchanged, /68\.95/);
    assert.ok(formatted.nextStep.length > 0);

    // 3. Stale token returns 409 with fresh retry_preview_token and zero writes
    const staleRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: {
          dry_run: false,
          preview_token: `${dryJson.preview_token}tampered`,
          items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
        }
      }),
      env
    });
    assert.equal(staleRes.status, 409);
    const staleJson = await staleRes.json();
    assert.ok(staleJson.retry_preview_token);

    // 4. Retry with fresh token succeeds via minimal bulk_update_price_quantity payload
    simulate25016 = false;
    const okRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: {
          dry_run: false,
          preview_token: failJson.retry_preview_token,
          items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
        }
      }),
      env
    });
    const okJson = await okRes.json();
    assert.equal(okJson.success, true);
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(COLDPLAY_ID).current_list_price, 64.09);
    const bulkCall = calls.filter(c => c.url.includes('/bulk_update_price_quantity')).pop();
    assert.deepEqual(bulkCall.body, {
      requests: [{
        sku: COLDPLAY_SKU,
        offers: [{ offerId: COLDPLAY_OFFER_ID, price: { currency: 'USD', value: '64.09' } }]
      }]
    });
  });

  it('reprice-apply coordinates Best Offer Auto Accept below the new BIN on error 25002 with a single offer PUT', async () => {
    seedColdplay();
    const calls = [];
    let liveOfferPrice = '69.61';
    let liveAutoAcceptPrice = 70.00;
    let liveAutoDeclinePrice = 55.00;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      calls.push({ method, url: u, body });
      if (u.includes('/sell/inventory/v1/offer?') && method === 'GET') {
        return jsonRes({
          offers: [{
            offerId: COLDPLAY_OFFER_ID,
            sku: COLDPLAY_SKU,
            status: 'PUBLISHED',
            listing: { listingId: COLDPLAY_LISTING_ID }
          }],
          total: 1
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
        return jsonRes({
          offerId: COLDPLAY_OFFER_ID,
          sku: COLDPLAY_SKU,
          marketplaceId: 'EBAY_US',
          format: 'FIXED_PRICE',
          status: 'PUBLISHED',
          listing: { listingId: COLDPLAY_LISTING_ID },
          categoryId: '261328',
          availableQuantity: 1,
          listingDescription: `<div class="outpost">${'Coldplay signed memorabilia detail. '.repeat(30)}</div>`,
          pricingSummary: { price: { currency: 'USD', value: liveOfferPrice } },
          listingPolicies: {
            fulfillmentPolicyId: 'fp',
            paymentPolicyId: 'pp',
            returnPolicyId: 'rp',
            bestOfferTerms: {
              bestOfferEnabled: true,
              autoAcceptPrice: liveAutoAcceptPrice,
              autoDeclinePrice: liveAutoDeclinePrice
            }
          }
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
        liveOfferPrice = body?.pricingSummary?.price?.value || liveOfferPrice;
        liveAutoAcceptPrice = body?.listingPolicies?.bestOfferTerms?.autoAcceptPrice ?? liveAutoAcceptPrice;
        liveAutoDeclinePrice = body?.listingPolicies?.bestOfferTerms?.autoDeclinePrice ?? liveAutoDeclinePrice;
        return jsonRes({});
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        return jsonRes({
          responses: [{
            statusCode: 400,
            sku: COLDPLAY_SKU,
            offerId: COLDPLAY_OFFER_ID,
            errors: [{
              errorId: 25002,
              domain: 'API_INVENTORY',
              category: 'REQUEST',
              message: 'A user error has occurred. The Best Offer Auto Accept Price must be less than the Buy It Now price.',
              parameters: [
                { name: 'fixedPrice', value: '64.09' },
                { name: 'currency', value: 'USD' },
                { name: 'ItemID', value: COLDPLAY_LISTING_ID },
                { name: 'SKU', value: COLDPLAY_SKU }
              ]
            }]
          }]
        }, 207);
      }
      return jsonRes({}, 200);
    };

    const dryRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: { dry_run: true, items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance' }] }
      }),
      env
    });
    const dryJson = await dryRes.json();
    assert.equal(dryRes.status, 200);
    assert.ok(dryJson.preview_token);

    const okRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: {
          dry_run: false,
          preview_token: dryJson.preview_token,
          items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
        }
      }),
      env
    });
    const okJson = await okRes.json();
    assert.equal(okJson.success, true);
    assert.equal(okJson.results[0].ebay_sync_status, 'success');
    assert.equal(okJson.results[0].new_price, 64.09);
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(COLDPLAY_ID).current_list_price, 64.09);

    const offerPut = calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/offer/')).pop();
    assert.ok(offerPut, 'must PUT the coordinated offer update');
    assert.equal(offerPut.body.pricingSummary.price.value, '64.09');
    assert.equal(offerPut.body.listingPolicies.bestOfferTerms.autoAcceptPrice, 64.08);
    assert.ok(!('offerId' in offerPut.body), 'read-only offerId must be stripped');
    assert.ok(!('sku' in offerPut.body), 'read-only sku must be stripped');
    assert.ok(!('marketplaceId' in offerPut.body), 'read-only marketplaceId must be stripped');
    assert.ok(!('format' in offerPut.body), 'read-only format must be stripped');
    assert.ok(!('status' in offerPut.body), 'read-only status must be stripped');
    assert.ok(!('listing' in offerPut.body), 'read-only listing must be stripped');
    assert.ok(offerPut.body.listingDescription && offerPut.body.listingDescription.length > 0, 'managed description must be replayed unchanged');
  });

  it('reprice-apply surfaces exact 25002, unchanged price, and Best Offer next step (zero Custom Label) when coordination is unsafe', async () => {
    seedColdplay();
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (u.includes('/sell/inventory/v1/offer?') && method === 'GET') {
        return jsonRes({
          offers: [{
            offerId: COLDPLAY_OFFER_ID,
            sku: COLDPLAY_SKU,
            status: 'PUBLISHED',
            listing: { listingId: COLDPLAY_LISTING_ID }
          }],
          total: 1
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
        return jsonRes({
          offerId: COLDPLAY_OFFER_ID,
          sku: COLDPLAY_SKU,
          status: 'PUBLISHED',
          listing: { listingId: COLDPLAY_LISTING_ID },
          availableQuantity: 1,
          pricingSummary: { price: { currency: 'USD', value: '69.61' } },
          listingPolicies: {
            fulfillmentPolicyId: 'fp',
            paymentPolicyId: 'pp',
            returnPolicyId: 'rp',
            bestOfferTerms: { bestOfferEnabled: true, autoAcceptPrice: 70.00 }
          }
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
        throw new Error('Coordination must never PUT a full offer without a replayed description');
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        return jsonRes({
          responses: [{
            statusCode: 400,
            sku: COLDPLAY_SKU,
            offerId: COLDPLAY_OFFER_ID,
            errors: [{
              errorId: 25002,
              domain: 'API_INVENTORY',
              category: 'REQUEST',
              message: 'A user error has occurred. The Best Offer Auto Accept Price must be less than the Buy It Now price.',
              parameters: [
                { name: 'fixedPrice', value: '64.09' },
                { name: 'currency', value: 'USD' },
                { name: 'ItemID', value: COLDPLAY_LISTING_ID },
                { name: 'SKU', value: COLDPLAY_SKU }
              ]
            }]
          }]
        }, 207);
      }
      return jsonRes({}, 200);
    };

    const dryRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: { dry_run: true, items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance' }] }
      }),
      env
    });
    const dryJson = await dryRes.json();
    assert.ok(dryJson.preview_token);

    const failRes = await repriceApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/items/reprice-apply', {
        cookie,
        body: {
          dry_run: false,
          preview_token: dryJson.preview_token,
          items: [{ id: COLDPLAY_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
        }
      }),
      env
    });
    const failJson = await failRes.json();
    assert.equal(failJson.success, false);
    assert.equal(failJson.code, 'EBAY_25002');
    assert.match(failJson.error, /Best Offer Auto Accept/i);
    assert.match(failJson.unchanged_note, /68\.95/);
    assert.match(failJson.next_step, /Best Offer Auto Accept/i);
    assert.equal(failJson.next_step.includes('Custom Label'), false);
    assert.ok(failJson.retry_preview_token);
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(COLDPLAY_ID).current_list_price, 68.95);

    const formatted = formatStructuredModalError({ data: failJson, message: failJson.error });
    assert.equal(formatted.code, 'eBay Error 25002');
    assert.match(formatted.nextStep, /Best Offer Auto Accept/i);
    assert.equal(formatted.nextStep.includes('Custom Label'), false);
  });

  it('apiFetch surfaces results[0] error instead of generic "Request failed"', async () => {
    globalThis.fetch = async () => jsonRes({
      success: false,
      failed_count: 1,
      results: [{
        id: COLDPLAY_ID,
        success: false,
        code: 'EBAY_25016',
        field: 'DESCRIPTION',
        error: 'The A description is required. value is invalid.',
        ebay_error: {
          error_id: 25016,
          field: 'DESCRIPTION',
          message: 'The A description is required. value is invalid.',
          parameters: [{ name: '0', value: 'DESCRIPTION' }]
        },
        unchanged_note: 'Outpost price ($68.95) was not changed.',
        next_step: 'Retry with bulk_update_price_quantity.'
      }]
    }, 200);

    await assert.rejects(
      () => apiFetch('/api/items/reprice-apply', { method: 'POST', body: '{}' }),
      (err) => {
        assert.match(err.message, /25016/);
        assert.equal(err.message.includes('Request failed'), false);
        assert.equal(err.code, 'EBAY_25016');
        assert.equal(err.field, 'DESCRIPTION');
        return true;
      }
    );
  });

  it('migrate-item preview preserves listing ID and reports relist alternative for auction listings', async () => {
    seedColdplay({ ebay_offer_id: null });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) return jsonRes({ access_token: 'app-tok', expires_in: 7200 });
      if (u.includes('/sell/inventory/v1/offer?')) return jsonRes({ offers: [] }, 404);
      if (u.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonRes({
          title: 'Coldplay Signed Vinyl Sleeve',
          price: { value: '64.09', currency: 'USD' },
          buyingOptions: ['AUCTION'],
          description: '<p>Live auction description</p>',
          estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }]
        });
      }
      return jsonRes({});
    };

    const prevRes = await migrateItemPost({
      request: makeReq(`https://techtrekgt.com/outpost/api/items/${COLDPLAY_ID}/ebay/migrate`, {
        cookie,
        body: { mode: 'preview' }
      }),
      env,
      params: { id: COLDPLAY_ID }
    });
    const prevJson = await prevRes.json();
    assert.equal(prevRes.status, 200);
    assert.equal(prevJson.ebay_listing_id, COLDPLAY_LISTING_ID);
    assert.equal(prevJson.in_place_supported, false);
    assert.match(prevJson.relist_alternative, /Auction/i);
    assert.equal(prevJson.preserved_fields.ebay_listing_id, COLDPLAY_LISTING_ID);
  });

  it('sync-apply rejects unconfirmed description push on omitted Sell API listingDescription', async () => {
    const item = seedColdplay();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/identity/v1/oauth2/token')) return jsonRes({ access_token: 'app-tok', expires_in: 7200 });
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        return jsonRes({
          sku: COLDPLAY_SKU,
          condition: 'USED_EXCELLENT',
          product: { title: 'Coldplay Signed Vinyl Sleeve', imageUrls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg'] }
        });
      }
      if (u.includes('/sell/inventory/v1/offer?')) {
        return jsonRes({
          offers: [{
            offerId: COLDPLAY_OFFER_ID,
            sku: COLDPLAY_SKU,
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { currency: 'USD', value: '64.09' } },
            listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' }
          }],
          total: 1
        });
      }
      if (u.includes('/buy/browse/v1/item/get_item_by_legacy_id')) {
        return jsonRes({ description: '<p>Live buyer description on eBay</p>' });
      }
      return jsonRes({});
    };

    const preview = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory: {
        sku: COLDPLAY_SKU,
        condition: 'USED_EXCELLENT',
        product: { title: 'Coldplay Signed Vinyl Sleeve', imageUrls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg'] }
      },
      liveOffer: {
        offerId: COLDPLAY_OFFER_ID,
        sku: COLDPLAY_SKU,
        status: 'PUBLISHED',
        availableQuantity: 1,
        pricingSummary: { price: { currency: 'USD', value: '64.09' } },
        listing: { listingId: COLDPLAY_LISTING_ID, listingStatus: 'ACTIVE' }
      },
      selectedFields: ['description'],
      browseLiveDescription: '<p>Live buyer description on eBay</p>'
    });

    const applyRes = await syncApplyPost({
      request: makeReq('https://techtrekgt.com/outpost/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: COLDPLAY_ID,
          direction: 'push',
          selected_fields: ['description'],
          preview_token: preview.preview_token,
          idempotency_key: 'idemp_cp_desc_guard_1'
        }
      }),
      env
    });
    assert.equal(applyRes.status, 409);
    const applyJson = await applyRes.json();
    assert.equal(applyJson.code, 'DESCRIPTION_REPLACEMENT_CONFIRM_REQUIRED');
  });
});
