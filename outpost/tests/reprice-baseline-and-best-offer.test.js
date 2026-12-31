import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { onRequestPost as repriceApplyPost } from '../functions/api/items/reprice-apply.js';
import { ATTENTION_RULES, evaluateAttentionRules } from '../functions/utils/attentionEngine.js';
import {
  buildOutpostComparableState,
  buildEbayComparableState,
  parseAttributesObject
} from '../functions/utils/syncPreview.js';
import { buildEstablishBaselineStatement } from '../functions/utils/syncSnapshot.js';
import { executeReconcileInventory } from '../functions/api/ebay/reconcile-inventory.js';
import {
  computeBestOfferAutoAcceptPlan,
  extractEbayOfferPrice,
  previewEbayPriceCoordination
} from '../functions/api/ebay/tokenHelper.js';
import {
  ADOPT_LISTING_COPY,
  BEST_OFFER_AUTO_ACCEPT_COPY,
  formatBestOfferAutoAcceptNotice,
  formatBestOfferThresholdRows,
  formatFloorBasisSummary,
  formatStructuredModalError
} from '../src/utils/plainEnglishCopy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const JWT_SECRET = 'test-reprice-baseline-jwt-secret-0123456789abcdef';
const ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_ID = 'usr-reprice-baseline';
const ITEM_ID = 'item-reprice-baseline-1';
const SKU = 'OP-261116-MGUP';
const LISTING_ID = '336925296206';
const OFFER_ID = '426254966011';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment';
const OUTPOST_DESC = `<div class="outpost">${'Coldplay Ghost Stories autographed memorabilia details. '.repeat(30)}</div>`;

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
  return new Response(body == null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeReq(body, cookie) {
  return new Request('https://techtrekgt.com/outpost/api/items/reprice-apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body || {})
  });
}

function makeLiveInventory(overrides = {}) {
  return {
    sku: SKU,
    condition: 'USED_EXCELLENT',
    product: {
      title: 'Coldplay Signed Vinyl Sleeve',
      description: OUTPOST_DESC,
      aspects: { Brand: ['Parlophone'], Artist: ['Coldplay'] },
      imageUrls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg']
    },
    availability: { shipToLocationAvailability: { quantity: 1 } },
    ...overrides
  };
}

function makeLiveOffer({ price = '68.95', autoAccept = 70.00, autoDecline = 55.00, listingDescription = OUTPOST_DESC } = {}) {
  const offer = {
    offerId: OFFER_ID,
    sku: SKU,
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    categoryId: '108857',
    availableQuantity: 1,
    pricingSummary: { price: { currency: 'USD', value: price } },
    listing: { listingId: LISTING_ID, listingStatus: 'ACTIVE', soldQuantity: 0 },
    listingPolicies: {
      fulfillmentPolicyId: 'fp',
      paymentPolicyId: 'pp',
      returnPolicyId: 'rp',
      bestOfferTerms: { bestOfferEnabled: true, autoAcceptPrice: autoAccept, autoDeclinePrice: autoDecline }
    }
  };
  if (listingDescription !== null) offer.listingDescription = listingDescription;
  return offer;
}

function parseSnapshot(row, column) {
  return JSON.parse(row[column] || '{}');
}

describe('Outpost reprice baseline hygiene, Best Offer BIN coordination, and reconcile auto-clear', () => {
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

    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, role, created_at)
      VALUES (?, 'owner@techtrekgt.test', 'salt:hash', 'Owner', 'admin', datetime('now'))
    `).run(USER_ID);
    const encA = await encryptToken('access-tok', ENC_KEY);
    const encR = await encryptToken('refresh-tok', ENC_KEY);
    const exp = new Date(Date.now() + 7200000).toISOString();
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
      VALUES ('tok-rb-1', ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(USER_ID, encA, encR, exp, exp, WRITE_SCOPES);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
      VALUES ('inv-rb-1', ?, 'INV-RB-01', 100.0)
    `).run(USER_ID);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function seedItem(overrides = {}) {
    const row = {
      id: ITEM_ID,
      sku: SKU,
      item_name: 'Coldplay Signed Vinyl Sleeve',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: LISTING_ID,
      ebay_offer_id: OFFER_ID,
      ebay_inventory_sku: SKU,
      item_condition: 'USED_EXCELLENT',
      condition_notes: null,
      current_list_price: 68.95,
      min_sell_price: 64.09,
      unit_price: 45.00,
      true_total_cost: 50.00,
      est_shipping_cost: 5.00,
      buyer_shipping_cost: 0,
      platform_flat_fee: 0.40,
      platform_fee_pct: 13.6,
      boost_pct: 0,
      quantity: 1,
      attributes: JSON.stringify({
        ebay_title: 'Coldplay Signed Vinyl Sleeve',
        ebay_description: OUTPOST_DESC,
        image_urls: ['https://i.ebayimg.com/images/g/coldplay1/s-l1600.jpg'],
        ebay_aspects: { Brand: ['Parlophone'], Artist: ['Coldplay'] }
      }),
      ...overrides
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, item_condition,
        current_list_price, min_sell_price, unit_price, true_total_cost,
        est_shipping_cost, buyer_shipping_cost, platform_flat_fee, platform_fee_pct, boost_pct,
        quantity, attributes, created_at, updated_at
      ) VALUES (?, ?, 'inv-rb-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      row.id, USER_ID, row.sku, row.item_name, row.status, row.listing_status,
      row.ebay_listing_id, row.ebay_offer_id, row.ebay_inventory_sku, row.item_condition,
      row.current_list_price, row.min_sell_price, row.unit_price, row.true_total_cost,
      row.est_shipping_cost, row.buyer_shipping_cost, row.platform_flat_fee, row.platform_fee_pct, row.boost_pct,
      row.quantity, row.attributes
    );
    return row;
  }

  async function seedBaseline(item, liveOffer) {
    const attrs = parseAttributesObject(item.attributes).value;
    const outpostState = buildOutpostComparableState(item, attrs);
    const ebayState = buildEbayComparableState(makeLiveInventory(), liveOffer);
    const stmt = await buildEstablishBaselineStatement(db, USER_ID, item, outpostState, ebayState, 'base_rb_1');
    await stmt.run();
  }

  function getBaselineRow() {
    return db._raw.prepare('SELECT * FROM ebay_sync_snapshots WHERE user_id = ? AND item_id = ?').get(USER_ID, ITEM_ID);
  }

  function getItemRow() {
    return db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(ITEM_ID);
  }

  function installEbayStub(state) {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null;
      calls.push({ method, url: u, body });
      if (u.includes('/sell/inventory/v1/offer?') && method === 'GET') {
        return jsonRes({
          offers: [{ offerId: OFFER_ID, sku: SKU, status: 'PUBLISHED', listing: { listingId: LISTING_ID } }],
          total: 1
        });
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'GET') {
        const price = state.readBackOverride != null ? state.readBackOverride : state.price;
        return jsonRes(makeLiveOffer({
          price,
          autoAccept: state.autoAccept,
          autoDecline: state.autoDecline,
          listingDescription: state.listingDescription
        }));
      }
      if (u.includes('/sell/inventory/v1/offer/') && method === 'PUT') {
        state.price = body?.pricingSummary?.price?.value || state.price;
        state.autoAccept = body?.listingPolicies?.bestOfferTerms?.autoAcceptPrice ?? state.autoAccept;
        state.autoDecline = body?.listingPolicies?.bestOfferTerms?.autoDeclinePrice ?? state.autoDecline;
        return jsonRes({});
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        if (state.bulkBehavior === '25002') {
          return jsonRes({
            responses: [{
              statusCode: 400,
              sku: SKU,
              offerId: OFFER_ID,
              errors: [{
                errorId: 25002,
                domain: 'API_INVENTORY',
                category: 'REQUEST',
                message: 'A user error has occurred. The Best Offer Auto Accept Price must be less than the Buy It Now price.',
                parameters: [{ name: 'fixedPrice', value: '64.09' }, { name: 'ItemID', value: LISTING_ID }, { name: 'SKU', value: SKU }]
              }]
            }]
          }, 207);
        }
        if (state.bulkBehavior === '25016') {
          return jsonRes({
            responses: [{
              statusCode: 400,
              sku: SKU,
              offerId: OFFER_ID,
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
        state.price = body?.requests?.[0]?.offers?.[0]?.price?.value || state.price;
        return jsonRes({ responses: [{ statusCode: 200, sku: SKU, offerId: OFFER_ID }] });
      }
      return jsonRes({}, 200);
    };
    return calls;
  }

  it('dry_run preview shows the Best Offer Auto Accept adjustment and never writes baseline, price, or audit', async () => {
    const item = seedItem();
    await seedBaseline(item, makeLiveOffer({ price: '68.95' }));
    const before = getBaselineRow();
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: OUTPOST_DESC,
      bulkBehavior: 'ok',
      readBackOverride: null
    };
    const calls = installEbayStub(state);

    const res = await repriceApplyPost({
      request: makeReq({ dry_run: true, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance' }] }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.success, true);
    const row = json.results[0];
    assert.equal(row.new_price, 64.09);
    assert.equal(row.best_offer_auto_accept.will_adjust_auto_accept, true);
    assert.equal(row.best_offer_auto_accept.auto_accept_price, 70);
    assert.equal(row.best_offer_auto_accept.proposed_auto_accept_price, 64.08);
    assert.equal(row.best_offer_auto_accept.coordination_supported, true);

    assert.equal(calls.some(c => c.url.includes('bulk_update_price_quantity')), false);
    assert.equal(calls.some(c => c.method === 'PUT'), false);
    assert.equal(getItemRow().current_list_price, 68.95);
    const after = getBaselineRow();
    assert.equal(after.outpost_snapshot_json, before.outpost_snapshot_json);
    assert.equal(after.ebay_snapshot_json, before.ebay_snapshot_json);
    assert.equal(after.last_operation_id, before.last_operation_id);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS c FROM sync_audit').get().c, 0);
  });

  it('failed 25002 apply leaves item price and baseline unchanged and the next reconcile reports zero conflict', async () => {
    const item = seedItem();
    await seedBaseline(item, makeLiveOffer({ price: '68.95' }));
    const before = getBaselineRow();
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: null,
      bulkBehavior: '25002',
      readBackOverride: null
    };
    installEbayStub(state);

    const res = await repriceApplyPost({
      request: makeReq({ dry_run: false, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }] }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(json.success, false);
    assert.equal(json.failed_count, 1);
    assert.equal(json.code, 'EBAY_25002');
    assert.match(json.next_step, /Best Offer Auto Accept/i);
    assert.match(json.next_step, /Buy It Now/i);
    assert.equal(json.next_step.includes('Custom Label'), false);
    assert.equal(json.results[0].baseline_advanced, false);
    assert.equal(json.results[0].field_sync_status.current_list_price, 'in_sync');

    assert.equal(getItemRow().current_list_price, 68.95);
    const after = getBaselineRow();
    assert.equal(after.outpost_snapshot_json, before.outpost_snapshot_json);
    assert.equal(after.ebay_snapshot_json, before.ebay_snapshot_json);

    const recRes = await executeReconcileInventory(env, USER_ID, {
      actor: 'jon_ui',
      accessToken: 'mock-tok',
      preloadedOrders: [],
      preloadedCanonical: {
        fetchedAt: '2026-12-31T15:00:00Z',
        stats: { subrequests: 0 },
        rawByListingId: new Map([[LISTING_ID, {
          liveInventory: makeLiveInventory(),
          liveOffer: makeLiveOffer({ price: '68.95' }),
          activeListing: null,
          fetchSource: 'sell_inventory_item_and_offer'
        }]]),
        rawBySku: new Map()
      }
    });
    assert.equal(recRes.httpStatus, 200);
    assert.equal(recRes.body.counts.conflict, 0);
    assert.equal(recRes.body.counts.no_changes, 1);
  });

  it('read-back mismatch restores item price and baseline and returns EBAY_PRICE_NOT_PERSISTED', async () => {
    const item = seedItem();
    await seedBaseline(item, makeLiveOffer({ price: '68.95' }));
    const before = getBaselineRow();
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: OUTPOST_DESC,
      bulkBehavior: 'ok',
      readBackOverride: '68.95'
    };
    installEbayStub(state);

    const res = await repriceApplyPost({
      request: makeReq({ dry_run: false, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }] }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(json.success, false);
    assert.equal(json.code, 'EBAY_PRICE_NOT_PERSISTED');
    assert.match(json.error, /read-back mismatch/i);
    assert.match(json.error, /64\.09/);
    assert.match(json.unchanged_note, /68\.95/);
    assert.equal(json.next_step.includes('Custom Label'), false);
    assert.equal(json.results[0].baseline_advanced, false);

    assert.equal(getItemRow().current_list_price, 68.95);
    const after = getBaselineRow();
    assert.equal(after.outpost_snapshot_json, before.outpost_snapshot_json);
    assert.equal(after.ebay_snapshot_json, before.ebay_snapshot_json);
    const outcome = db._raw.prepare("SELECT result, operation FROM sync_audit WHERE item_id = ? AND phase = 'outcome' ORDER BY rowid DESC LIMIT 1").get(ITEM_ID);
    assert.equal(outcome.result, 'failed');
  });

  it('successful 25002 coordination advances item price and baseline atomically after verified read-back', async () => {
    const item = seedItem();
    await seedBaseline(item, makeLiveOffer({ price: '68.95' }));
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: OUTPOST_DESC,
      bulkBehavior: '25002',
      readBackOverride: null
    };
    const calls = installEbayStub(state);

    const dryJson = await (await repriceApplyPost({
      request: makeReq({ dry_run: true, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance' }] }, cookie),
      env
    })).json();
    assert.equal(dryJson.results[0].best_offer_auto_accept.will_adjust_auto_accept, true);
    assert.equal(dryJson.results[0].best_offer_auto_accept.proposed_auto_accept_price, 64.08);

    const res = await repriceApplyPost({
      request: makeReq({
        dry_run: false,
        preview_token: dryJson.preview_token,
        items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }]
      }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.results[0].ebay_sync_status, 'success');
    assert.equal(json.results[0].baseline_advanced, true);
    assert.equal(json.results[0].field_sync_status.current_list_price, 'in_sync');
    assert.equal(json.results[0].best_offer_auto_accept.auto_accept_price, 70);
    assert.equal(json.results[0].best_offer_auto_accept.proposed_auto_accept_price, 64.08);
    assert.equal(json.field_sync_status.current_list_price, 'in_sync');

    const offerPut = calls.filter(c => c.method === 'PUT' && c.url.includes('/sell/inventory/v1/offer/')).pop();
    assert.ok(offerPut);
    assert.equal(offerPut.body.pricingSummary.price.value, '64.09');
    assert.equal(offerPut.body.listingPolicies.bestOfferTerms.autoAcceptPrice, 64.08);
    assert.ok(offerPut.body.listingDescription && offerPut.body.listingDescription.length > 0);

    assert.equal(getItemRow().current_list_price, 64.09);
    const baseline = getBaselineRow();
    assert.equal(parseSnapshot(baseline, 'outpost_snapshot_json').current_list_price, 6409);
    assert.equal(parseSnapshot(baseline, 'ebay_snapshot_json').current_list_price, 6409);
    assert.equal(baseline.last_operation_id, json.results[0].operation_id);
  });

  it('D1 transaction failure rolls back item price and baseline (no partial commit)', async () => {
    const item = seedItem();
    await seedBaseline(item, makeLiveOffer({ price: '68.95' }));
    const before = getBaselineRow();
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: OUTPOST_DESC,
      bulkBehavior: 'ok',
      readBackOverride: null
    };
    installEbayStub(state);

    db.batch = async (statements) => {
      db._raw.exec('BEGIN');
      try {
        for (const s of statements) await s.run();
        throw new Error('simulated D1 transaction failure');
      } catch (e) {
        db._raw.exec('ROLLBACK');
        throw e;
      }
    };

    const res = await repriceApplyPost({
      request: makeReq({ dry_run: false, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance', sync_ebay: true }] }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(json.success, false);
    assert.equal(json.code, 'D1_COMMIT_FAILED');
    assert.match(json.unchanged_note, /rolled back/i);
    assert.equal(json.results[0].baseline_advanced, false);

    assert.equal(getItemRow().current_list_price, 68.95);
    const after = getBaselineRow();
    assert.equal(after.outpost_snapshot_json, before.outpost_snapshot_json);
    assert.equal(after.ebay_snapshot_json, before.ebay_snapshot_json);
    assert.equal(after.last_operation_id, before.last_operation_id);
  });

  it('attention auto-clears a stale reconcile conflict when current Outpost price equals the eBay snapshot', () => {
    const item = seedItem();
    const baseArgs = {
      sales: [],
      syncSettings: {},
      latestReconcileRun: {
        id: 'rec_stale_1',
        conflict_count: 1,
        error_count: 0,
        started_at: '2026-12-31 14:00:46',
        completed_at: '2026-12-31 14:00:46'
      },
      reconcileItems: [{
        item_id: ITEM_ID,
        sku_snapshot: SKU,
        title_snapshot: item.item_name,
        ebay_listing_id: LISTING_ID,
        outcome: 'conflict',
        diff_json: JSON.stringify({
          field_summary: { conflict_fields: ['current_list_price'] },
          three_way_fields: [{
            field: 'current_list_price',
            outcome: 'conflict',
            outpost_value: 69.61,
            ebay_value: 64.09
          }]
        })
      }],
      mode: 'd1_only',
      nowMs: Date.parse('2026-12-31T15:00:00Z')
    };

    const cleared = evaluateAttentionRules({
      ...baseArgs,
      items: [item],
      syncSnapshots: [{
        item_id: ITEM_ID,
        ebay_snapshot_json: JSON.stringify({ current_list_price: 6895 })
      }]
    });
    assert.equal(cleared.findings.some(f => f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR), false);

    const stillConflict = evaluateAttentionRules({
      ...baseArgs,
      items: [{ ...item, current_list_price: 69.61 }],
      syncSnapshots: [{
        item_id: ITEM_ID,
        ebay_snapshot_json: JSON.stringify({ current_list_price: 6895 })
      }]
    });
    assert.equal(stillConflict.findings.some(f => f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR), true);

    const equalStoredValues = evaluateAttentionRules({
      ...baseArgs,
      items: [{ ...item, current_list_price: 68.95 }],
      syncSnapshots: [],
      reconcileItems: [{
        item_id: ITEM_ID,
        sku_snapshot: SKU,
        title_snapshot: item.item_name,
        ebay_listing_id: LISTING_ID,
        outcome: 'conflict',
        diff_json: JSON.stringify({
          field_summary: { conflict_fields: ['current_list_price'] },
          three_way_fields: [{
            field: 'current_list_price',
            outcome: 'conflict',
            outpost_value: 68.95,
            ebay_value: 68.95
          }]
        })
      }]
    });
    assert.equal(equalStoredValues.findings.some(f => f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR), false);
  });

  it('Best Offer plan and copy helpers describe auto-accept lowering without Custom Label text', () => {
    const offer = makeLiveOffer({ autoAccept: 70.00, autoDecline: 55.00 });
    const plan = computeBestOfferAutoAcceptPlan(offer, 64.09);
    assert.equal(plan.will_adjust_auto_accept, true);
    assert.equal(plan.auto_accept_price, 70);
    assert.equal(plan.proposed_auto_accept_price, 64.08);
    assert.equal(plan.will_adjust_auto_decline, false);
    assert.equal(extractEbayOfferPrice(offer), 68.95);

    const collidingDeclinePlan = computeBestOfferAutoAcceptPlan(makeLiveOffer({ autoAccept: 70.00, autoDecline: 65.00 }), 64.09);
    assert.equal(collidingDeclinePlan.will_adjust_auto_accept, true);
    assert.equal(collidingDeclinePlan.will_adjust_auto_decline, true);
    assert.equal(collidingDeclinePlan.proposed_auto_decline_price, 64.07);

    const notice = formatBestOfferAutoAcceptNotice({
      will_adjust_auto_accept: true,
      auto_accept_price: 70,
      proposed_auto_accept_price: 64.08,
      coordination_supported: true
    });
    assert.match(notice, /\$70\.00/);
    assert.match(notice, /\$64\.08/);
    assert.match(notice, /Buy It Now/i);
    const unsupported = formatBestOfferAutoAcceptNotice({
      will_adjust_auto_accept: true,
      auto_accept_price: 70,
      proposed_auto_accept_price: 64.08,
      coordination_supported: false
    });
    assert.match(unsupported, /Adopt this listing in place/i);

    const err25002 = formatStructuredModalError({
      data: {
        ebay_error: {
          error_id: 25002,
          message: 'The Best Offer Auto Accept Price must be less than the Buy It Now price.'
        }
      }
    });
    assert.match(err25002.nextStep, /Best Offer Auto Accept/i);
    assert.match(err25002.nextStep, /Buy It Now/i);
    assert.equal(err25002.nextStep.includes('Custom Label'), false);
    assert.equal(BEST_OFFER_AUTO_ACCEPT_COPY.nextStep25002.includes('Custom Label'), false);

    const modalSrc = fs.readFileSync(path.join(__dirname, '../src/components/comps/ReviewPriceChangeModal.jsx'), 'utf8');
    assert.ok(modalSrc.includes('reprice-best-offer-auto-accept-notice'));
    assert.ok(modalSrc.includes('formatBestOfferAutoAcceptNotice'));
    assert.ok(modalSrc.includes('reprice-best-offer-section'));
    assert.ok(modalSrc.includes('reprice-best-offer-auto-accept-row'));
    assert.ok(modalSrc.includes('reprice-best-offer-auto-decline-row'));
    assert.ok(modalSrc.includes('reprice-best-offer-block-reason'));
    assert.ok(modalSrc.includes('reprice-best-offer-unavailable'));
    assert.ok(modalSrc.includes('reprice-floor-basis-explanation'));
  });

  it('dry_run preview exposes floor basis ($53.90 vs $64.09), Best Offer auto-accept/decline old/new rows, and block reason when description is omitted', async () => {
    seedItem({
      current_list_price: 68.95,
      min_sell_price: 64.09,
      true_total_cost: 34.83,
      est_shipping_cost: 18.00,
      buyer_shipping_cost: 9.95,
      platform_flat_fee: 0.40,
      platform_fee_pct: 0.1495,
      boost_pct: 0.02
    });
    const state = {
      price: '68.95',
      autoAccept: 70.00,
      autoDecline: 55.00,
      listingDescription: null,
      bulkBehavior: 'ok',
      readBackOverride: null
    };
    installEbayStub(state);

    const res = await repriceApplyPost({
      request: makeReq({ dry_run: true, items: [{ id: ITEM_ID, suggested_price: 64.09, tier: 'comp_guidance' }] }, cookie),
      env
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.success, true);
    const row = json.results[0];

    // Floor basis explanation ($53.90 with buyer shipping offset vs $64.09 enforced)
    assert.equal(row.break_even_floor, 64.09);
    assert.equal(row.floor_basis.enforced_floor, 64.09);
    assert.equal(row.floor_basis.gross_floor_no_shipping_offset, 64.09);
    assert.equal(row.floor_basis.net_floor_with_buyer_shipping, 53.90);
    assert.equal(row.floor_basis.enforced_label, 'Enforced gross/target-margin floor (no buyer shipping offset)');
    assert.equal(row.floor_basis.net_estimate_label, 'Net-of-buyer-shipping estimate');
    assert.equal(row.floor_basis.buyer_shipping_cost, 9.95);
    assert.equal(row.floor_basis.difference, 10.19);
    assert.equal(row.floor_basis.has_basis_shift, true);
    assert.match(row.floor_basis.explanation, /\$64\.09/);
    assert.match(row.floor_basis.explanation, /gross\/target-margin floor/i);
    assert.match(row.floor_basis.explanation, /\$53\.90/);
    assert.match(row.floor_basis.explanation, /net-of-buyer-shipping estimate/i);
    assert.match(row.floor_basis.explanation, /\$9\.95/);
    const floorSummary = formatFloorBasisSummary(row.floor_basis);
    assert.equal(floorSummary.enforcedText, '$64.09');
    assert.equal(floorSummary.netFloorText, '$53.90');
    assert.match(floorSummary.enforcedLabel, /gross\/target-margin floor/i);
    assert.match(floorSummary.netBuyerShipLabel, /net-of-buyer-shipping estimate/i);

    const modalSrc = fs.readFileSync(path.join(__dirname, '../src/components/comps/ReviewPriceChangeModal.jsx'), 'utf8');
    assert.ok(modalSrc.includes('Enforced gross/target-margin floor (server clamped)'));

    // Best Offer auto-accept & auto-decline old/new rows plus block reason
    assert.equal(row.best_offer_auto_accept.status, 'enabled');
    assert.equal(row.best_offer_auto_accept.auto_accept_price, 70);
    assert.equal(row.best_offer_auto_accept.proposed_auto_accept_price, 64.08);
    assert.equal(row.best_offer_auto_accept.auto_decline_price, 55);
    assert.equal(row.best_offer_auto_accept.proposed_auto_decline_price, 55);
    assert.equal(row.best_offer_auto_accept.coordination_supported, false);
    assert.match(row.best_offer_auto_accept.blocked_reason, /omitted listingDescription/i);

    const boRows = formatBestOfferThresholdRows(row.best_offer_auto_accept, { isLinkedToEbay: true });
    assert.equal(boRows.status, 'enabled');
    assert.equal(boRows.autoAccept.oldText, '$70.00');
    assert.equal(boRows.autoAccept.newText, '$64.08');
    assert.equal(boRows.autoAccept.changed, true);
    assert.equal(boRows.autoDecline.oldText, '$55.00');
    assert.equal(boRows.autoDecline.newText, '$55.00');
    assert.equal(boRows.autoDecline.changed, false);
    assert.match(boRows.blockedReason, /omitted listingDescription/i);

    // Unavailable helper returns explicit reason instead of silent null
    const unavail = await previewEbayPriceCoordination(env, null, { listingId: LISTING_ID, newPrice: 64.09 });
    assert.equal(unavail.status, 'unavailable');
    assert.match(unavail.blocked_reason, /token unavailable/i);
    const unavailRows = formatBestOfferThresholdRows(null, { isLinkedToEbay: true });
    assert.equal(unavailRows.status, 'unavailable');
    assert.ok(unavailRows.blockedReason.length > 0);
  });

  it('adoption preview for linked partial_detached listings emits dismissible no-action info instead of SYNC_ERROR', () => {
    const item = seedItem();
    const { findings } = evaluateAttentionRules({
      items: [item],
      syncSnapshots: [{
        item_id: ITEM_ID,
        ebay_snapshot_json: JSON.stringify({
          description: '',
          _meta: { managed_status: 'partial_detached', listing_description_present: false, policies_present: true }
        })
      }],
      mode: 'd1_only'
    });
    const adoptCard = findings.find(f => f.rule === ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID && f.item_id === ITEM_ID);
    assert.ok(adoptCard);
    assert.equal(adoptCard.evidence.adoption_mode, 'hydrate_detached_offer');
    assert.equal(adoptCard.evidence.no_action_migration_needed, true);
    assert.match(adoptCard.evidence.clears_when, /dismiss/i);

    assert.ok(ADOPT_LISTING_COPY.alreadyLinkedTitle.length > 0);
    assert.equal(ADOPT_LISTING_COPY.dismissNoticeLabel, 'Dismiss notice');

    const attentionViewSrc = fs.readFileSync(path.join(__dirname, '../src/components/AttentionView.jsx'), 'utf8');
    assert.ok(attentionViewSrc.includes('hydrate_detached_offer: true'));
    assert.ok(attentionViewSrc.includes("errCode === 'ALREADY_MIGRATED'"));
    assert.ok(attentionViewSrc.includes('adopt-no-action-info'));
    assert.ok(attentionViewSrc.includes('ADOPT_LISTING_COPY.dismissNoticeLabel'));
    assert.ok(attentionViewSrc.includes('setMigrateError(e);'));
    assert.equal(attentionViewSrc.includes('{ message: migrateError }'), false);
  });
});


