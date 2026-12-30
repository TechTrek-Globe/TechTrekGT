/**
 * tests/audit-tranche-1-regressions.test.js
 * Regression suite for MUSE Audit Tranche 1 defects:
 *   #1 Reconcile instability & condition synonym normalization + queue/diff parity
 *   #2 Push/Pull Diff header mismatch
 *   #3 Comp outlier rejection & floor / negative-margin apply guard
 *   #4 Attention Critical stale reconcile run link & superseded metadata
 *   #9 Finance Bridge disabled affordance, VScout secret removal, Poll Interval 5-600,
 *      and MARKETPLACE_ACCOUNT_DELETION webhook flood detection & structured logging
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { resolveInventoryConditionEnum, resolveEbayConditionId } from '../functions/utils/ebayConditionPolicy.js';
import {
  normalizeConditionForSnapshot,
  valuesEqualNormalized,
  buildSnapshotPair,
  compareThreeWay
} from '../functions/utils/syncSnapshot.js';
import { buildDynamicSyncHeaderSummary, buildConfirmSummary, SYNC_OPERATIONS } from '../functions/utils/syncModel.js';
import { buildPullPreview, buildPushPreview } from '../functions/utils/syncPreview.js';
import {
  executeReconcileInventory,
  onRequestGetLatest
} from '../functions/api/ebay/reconcile-inventory.js';
import { fetchCanonicalInventorySnapshots } from '../functions/api/ebay/tokenHelper.js';
import {
  filterCompOutliers,
  evaluateApplyPriceGuard,
  parseBrowseSummaryItems
} from '../functions/utils/pricingComps.js';
import { computeManualAvg } from '../functions/utils/auction.js';
import { computeCompsSummary } from '../src/utils/ebayEnrichment.js';
import { onRequestPost as compsPostHandler } from '../functions/api/comps/index.js';
import {
  ATTENTION_RULES,
  evaluateAttentionRules,
  getAttentionQueue
} from '../functions/utils/attentionEngine.js';
import { onRequestPost as financePostHandler } from '../functions/api/sync/finance.js';
import {
  onRequestGet as syncSettingsGetHandler,
  onRequestPut as syncSettingsPutHandler,
  validateSyncIntervalMinutes
} from '../functions/api/sync/settings.js';
import {
  onRequestPost as webhookPostHandler,
  computeWebhookSignature,
  bufferToBase64
} from '../functions/api/ebay/webhook.js';
import { onRequestGet as webhookStatusGetHandler } from '../functions/api/ebay/webhook-status.js';
import {
  WEBHOOK_DELETION_FLOOD_THRESHOLD_15M,
  WEBHOOK_DELETION_FLOOD_THRESHOLD_60M
} from '../functions/utils/constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

const JWT_SECRET = 'test-tranche1-jwt-secret-32-bytes-minimum!!';
const ENC_KEY = 'test-tranche1-enc-key-32-bytes-minimum!!';
const WEBHOOK_SECRET = 'test-tranche1-webhook-secret-32-bytes-min!';
const USER_ID = 'usr-tranche1-owner';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = OFF;');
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
      const out = [];
      for (const s of statements) {
        if (typeof s.all === 'function' && /^[\s\n]*SELECT/i.test(s.toString ? '' : '')) {
          out.push(await s.all());
        } else if (typeof s.all === 'function') {
          try {
            out.push(await s.all());
          } catch (_) {
            out.push(await s.run());
          }
        } else {
          out.push(await s.run());
        }
      }
      return out;
    }
  };
}

function makeReq(url, { method = 'POST', cookie = '', body = undefined, headers = {} } = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
}

describe('Tranche 1 #1: Condition synonym normalization & Reconcile determinism', () => {
  it('normalizes condition synonyms identically across condition policy and snapshot compare', () => {
    assert.equal(resolveEbayConditionId(null, 'New with tags'), '1000');
    assert.equal(resolveEbayConditionId(null, 'Brand New'), '1000');
    assert.equal(resolveEbayConditionId(null, 'NWT'), '1000');
    assert.equal(resolveEbayConditionId(null, 'New without tags'), '1500');
    assert.equal(resolveEbayConditionId(null, 'New other (see details)'), '1500');
    assert.equal(resolveEbayConditionId(null, 'New with defects'), '1750');
    assert.equal(resolveEbayConditionId(null, 'Seller refurbished'), '2500');
    assert.equal(resolveEbayConditionId(null, 'Pre-owned'), '3000');

    assert.equal(normalizeConditionForSnapshot('New with tags'), 'NEW');
    assert.equal(normalizeConditionForSnapshot('Brand New'), 'NEW');
    assert.equal(normalizeConditionForSnapshot('New / Unopened'), 'NEW');
    assert.equal(normalizeConditionForSnapshot('New without tags'), 'NEW_OTHER');
    assert.equal(normalizeConditionForSnapshot('Pre-owned'), 'USED_GOOD');
    assert.equal(resolveInventoryConditionEnum(null, 'New with defects'), 'NEW_WITH_DEFECTS');

    assert.equal(valuesEqualNormalized('condition', 'New with tags', 'Brand New'), true);
    assert.equal(valuesEqualNormalized('condition', 'New with tags', 'NEW'), true);
    assert.equal(valuesEqualNormalized('condition', 'New with tags', 'Pre-owned'), false);
  });

  it('produces zero false condition diff in buildPullPreview and compareThreeWay', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const item = {
      id: 'item-cond-1',
      user_id: USER_ID,
      sku: 'OP-COND-1',
      item_name: 'New Jacket',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336900000001',
      ebay_offer_id: '426900000001',
      ebay_inventory_sku: 'OP-COND-1',
      item_condition: 'New with tags',
      current_list_price: 50,
      quantity: 1,
      attributes: JSON.stringify({ ebay_title: 'New Jacket' })
    };
    const liveInventory = {
      sku: 'OP-COND-1',
      condition: 'NEW',
      availability: { shipToLocationAvailability: { quantity: 1 } },
      product: { title: 'New Jacket', description: '', aspects: {}, imageUrls: [] }
    };
    const liveOffer = {
      offerId: '426900000001',
      sku: 'OP-COND-1',
      status: 'PUBLISHED',
      availableQuantity: 1,
      pricingSummary: { price: { value: '50.00', currency: 'USD' } },
      listing: { listingId: '336900000001', listingStatus: 'ACTIVE', soldQuantity: 0 }
    };

    const preview = await buildPullPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer
    });
    const condField = preview.fields.find(f => f.field === 'condition');
    assert.ok(condField);
    assert.equal(condField.changed, false);
    assert.equal(preview.changed_fields.some(f => f.field === 'condition'), false);
  });

  it('produces deterministic canonical snapshots even when offers arrive shuffled and retries transient 429', async () => {
    const origFetch = globalThis.fetch;
    let attempt = 0;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/sell/inventory/v1/inventory_item?')) {
        return new Response(JSON.stringify({
          inventoryItems: [
            { sku: 'OP-Z', product: { title: 'Z' } },
            { sku: 'OP-A', product: { title: 'A' } }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (s.includes('sku=OP-A')) {
        attempt++;
        if (attempt === 1) {
          return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
        }
        return new Response(JSON.stringify({
          offers: [
            { offerId: 'off-draft', sku: 'OP-A', status: 'UNPUBLISHED', listing: { listingId: '111' } },
            { offerId: 'off-pub-2', sku: 'OP-A', status: 'PUBLISHED', listing: { listingId: '222', listingStatus: 'ACTIVE' } },
            { offerId: 'off-pub-1', sku: 'OP-A', status: 'PUBLISHED', listing: { listingId: '333', listingStatus: 'ACTIVE' } }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ offers: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      const snap = await fetchCanonicalInventorySnapshots({ EBAY_ENV: 'sandbox' }, 'tok', { strict: true });
      const recA = snap.rawBySku.get('op-a');
      assert.ok(recA);
      assert.equal(recA.liveOffer.offerId, 'off-pub-1', 'PUBLISHED + lowest lexical offerId must win');
      assert.equal(attempt, 2, 'Should retry transient 429 once');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('promotes undismissed normalized Photos diff to push_available (never No Changes) and stays stable back-to-back', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET, TOKEN_ENCRYPTION_KEY: ENC_KEY, EBAY_ENV: 'sandbox' };
    const itemId = 'item-photo-parity';
    const attrs = {
      ebay_title: 'Signed Ball',
      ebay_description: '<p>Great ball</p>',
      image_urls: ['https://i.ebayimg.com/images/g/NEWLOCAL/s-l1600.jpg']
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        quantity, item_condition, image_url, attributes
      ) VALUES (?, ?, 'inv-1', 'OP-PP-1', 'Signed Ball', 'Listed', 'Active',
        '336900000010', '426900000010', 'OP-PP-1', 45, 1, 'Brand New', ?, ?)
    `).run(itemId, USER_ID, attrs.image_urls[0], JSON.stringify(attrs));

    const itemRow = db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(itemId);
    const outpostBaseline = {
      title: 'Signed Ball',
      description: '<p>Great ball</p>',
      aspects: {},
      category_id: null,
      condition: 'Brand New',
      current_list_price: 45,
      quantity: 1,
      image_urls: ['https://i.ebayimg.com/images/g/NEWLOCAL/s-l1600.jpg'],
      listing_status: 'Active'
    };
    const ebayBaseline = {
      ...outpostBaseline,
      image_urls: ['https://i.ebayimg.com/images/g/OLDEBAY/s-l1600.jpg']
    };
    const pair = await buildSnapshotPair(outpostBaseline, ebayBaseline);
    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        outpost_snapshot_json, ebay_snapshot_json, outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES ('snap-pp-1', ?, ?, '336900000010', '426900000010', 'OP-PP-1', ?, ?, ?, ?, ?, ?)
    `).run(
      USER_ID,
      itemId,
      JSON.stringify(pair.outpost_snapshot),
      JSON.stringify(pair.ebay_snapshot),
      JSON.stringify(pair.outpost_field_hashes),
      JSON.stringify(pair.ebay_field_hashes),
      pair.outpost_hash,
      pair.ebay_hash
    );

    const liveCanonical = {
      fetchedAt: '2026-12-25T16:00:00Z',
      stats: { subrequests: 2 },
      rawByListingId: new Map([
        ['336900000010', {
          liveInventory: {
            sku: 'OP-PP-1',
            condition: 'NEW',
            availability: { shipToLocationAvailability: { quantity: 1 } },
            product: {
              title: 'Signed Ball',
              description: '<p>Great ball</p>',
              aspects: {},
              imageUrls: ['https://i.ebayimg.com/images/g/OLDEBAY/s-l1600.jpg']
            }
          },
          liveOffer: {
            offerId: '426900000010',
            sku: 'OP-PP-1',
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '45.00', currency: 'USD' } },
            listing: { listingId: '336900000010', listingStatus: 'ACTIVE', soldQuantity: 0 }
          },
          activeListing: { listing_id: '336900000010', status: 'Active' },
          offerError: null,
          fetchSource: 'sell_inventory_item_and_offer'
        }]
      ]),
      rawBySku: new Map()
    };

    const run1 = await executeReconcileInventory(env, USER_ID, {
      preloadedCanonical: liveCanonical,
      preloadedOrders: []
    });
    const run2 = await executeReconcileInventory(env, USER_ID, {
      preloadedCanonical: liveCanonical,
      preloadedOrders: []
    });

    assert.equal(run1.body.counts.no_changes, 0, 'Item with undismissed Photos diff must not be No Changes');
    assert.equal(run1.body.counts.push_available, 1, 'Pushable local Photos diff routes to push_available');
    assert.deepEqual(run1.body.counts, run2.body.counts, 'Back-to-back runs must produce identical counts');
    assert.deepEqual(
      run1.body.groups.push_available[0].field_summary.push_fields,
      ['image_urls']
    );
  });
});

describe('Tranche 1 #2: Push/Pull Diff header accuracy', () => {
  it('updates dynamic header summary when Photos is checked and never says No fields will change', () => {
    const changed = [{ field: 'image_urls', label: 'Photos' }];

    const headerZeroSelected = buildDynamicSyncHeaderSummary({
      direction: 'push',
      listingId: '336900000010',
      selectedFields: [],
      changedFields: changed
    });
    assert.match(headerZeroSelected, /1 field differs/);
    assert.doesNotMatch(headerZeroSelected, /1 field differ\b/);
    assert.doesNotMatch(headerZeroSelected, /No fields.*will change/i);

    const headerPhotosSelected = buildDynamicSyncHeaderSummary({
      direction: 'push',
      listingId: '336900000010',
      selectedFields: ['image_urls'],
      changedFields: changed
    });
    assert.equal(headerPhotosSelected, 'Push to eBay: 1 field (Photos) on listing 336900000010 will change.');
    assert.doesNotMatch(headerPhotosSelected, /No fields.*will change/i);

    const serverSummary = buildConfirmSummary({
      operation: SYNC_OPERATIONS.PUSH_TO_EBAY,
      listingId: '336900000010',
      changedFields: [],
      availableChangedCount: 1
    });
    assert.match(serverSummary, /1 field differs/);
    assert.doesNotMatch(serverSummary, /1 field differ\b/);
    assert.doesNotMatch(serverSummary, /No fields.*will change/i);

    const pluralHeader = buildDynamicSyncHeaderSummary({
      direction: 'pull',
      listingId: '336900000010',
      selectedFields: [],
      changedFields: [
        { field: 'image_urls', label: 'Photos' },
        { field: 'current_list_price', label: 'Price' }
      ]
    });
    assert.match(pluralHeader, /2 fields differ/);
  });

  it('sets buildPushPreview no_changes=false when Photos differs even if unchecked by default', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const item = {
      id: 'item-push-photo',
      user_id: USER_ID,
      sku: 'OP-PHOTO-2',
      item_name: 'Helmet',
      status: 'Listed',
      ebay_listing_id: '336900000020',
      ebay_offer_id: '426900000020',
      ebay_inventory_sku: 'OP-PHOTO-2',
      current_list_price: 100,
      quantity: 1,
      image_url: 'https://i.ebayimg.com/images/g/NEWONE/s-l1600.jpg',
      attributes: JSON.stringify({
        ebay_title: 'Helmet',
        image_urls: ['https://i.ebayimg.com/images/g/NEWONE/s-l1600.jpg']
      })
    };
    const preview = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory: {
        sku: 'OP-PHOTO-2',
        condition: 'NEW',
        availability: { shipToLocationAvailability: { quantity: 1 } },
        product: {
          title: 'Helmet',
          description: '',
          aspects: {},
          imageUrls: ['https://i.ebayimg.com/images/g/OLDONE/s-l1600.jpg']
        }
      },
      liveOffer: {
        offerId: '426900000020',
        sku: 'OP-PHOTO-2',
        status: 'PUBLISHED',
        availableQuantity: 1,
        pricingSummary: { price: { value: '100.00', currency: 'USD' } },
        listing: { listingId: '336900000020', listingStatus: 'ACTIVE', soldQuantity: 0 }
      }
    });
    assert.equal(preview.changed_fields.some(f => f.field === 'image_urls'), true);
    assert.equal(preview.no_changes, false);
    assert.match(preview.confirm_summary, /1 field differs/);
  });

  it('lists the condition field on push preview but only surfaces it as a diff when explicitly requested', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const item = {
      id: 'item-push-cond',
      user_id: USER_ID,
      sku: 'OP-COND-PUSH',
      item_name: 'Condition Push Card',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336900000030',
      ebay_offer_id: '426900000030',
      ebay_inventory_sku: 'OP-COND-PUSH',
      item_condition: 'New / Unopened',
      current_list_price: 30,
      quantity: 1,
      attributes: JSON.stringify({ ebay_title: 'Condition Push Card' })
    };
    const liveInventory = {
      sku: 'OP-COND-PUSH',
      condition: 'USED_GOOD',
      availability: { shipToLocationAvailability: { quantity: 1 } },
      product: { title: 'Condition Push Card', description: '', aspects: {}, imageUrls: [] }
    };
    const liveOffer = {
      offerId: '426900000030',
      sku: 'OP-COND-PUSH',
      status: 'PUBLISHED',
      availableQuantity: 1,
      pricingSummary: { price: { value: '30.00', currency: 'USD' } },
      listing: { listingId: '336900000030', listingStatus: 'ACTIVE', soldQuantity: 0 }
    };

    // 1. Title-only patch: condition is listed for visibility but is not a reported diff
    const titleOnly = await buildPushPreview({
      env, userId: USER_ID, actor: 'jon_ui', item, liveInventory, liveOffer,
      patch: { title: 'Condition Push Card v2' }
    });
    const condField = titleOnly.fields.find(f => f.field === 'condition');
    assert.ok(condField, 'condition must be present in push preview fields');
    assert.equal(condField.changed, false);
    assert.equal(titleOnly.changed_fields.some(f => f.field === 'condition'), false);

    // 2. Explicit condition patch: condition is surfaced as a changed diff
    const condOnly = await buildPushPreview({
      env, userId: USER_ID, actor: 'jon_ui', item, liveInventory, liveOffer,
      patch: { condition: 'New / Unopened' }
    });
    assert.equal(condOnly.changed_fields.some(f => f.field === 'condition'), true);
    assert.equal(condOnly.revise_diff.condition.changed, true);
    assert.equal(condOnly.revise_diff.condition.to, 'New / Unopened');
  });
});

describe('Tranche 1 #3: Comp outlier rejection & floor / negative-margin apply guard', () => {
  it('rejects $8,585.85 outlier alongside $25 and $71.99 across all helpers', () => {
    const filtered = filterCompOutliers([25, 71.99, 8585.85]);
    assert.deepEqual(filtered.validValues, [25, 71.99]);
    assert.deepEqual(filtered.excludedValues, [8585.85]);
    assert.equal(filtered.avg, 48.5);
    assert.equal(filtered.median, 48.5);

    // Normal spread stays untouched
    const normal = filterCompOutliers([25, 50, 75]);
    assert.equal(normal.excludedValues.length, 0);
    assert.equal(normal.avg, 50);

    // computeManualAvg delegates to filterCompOutliers
    assert.equal(computeManualAvg(25, 71.99, 8585.85), 48.5);

    // computeCompsSummary filters outliers too
    const summary = computeCompsSummary({
      sold_comps: [{ price: 25 }, { price: 71.99 }, { price: 8585.85 }],
      active_comps: []
    });
    assert.equal(summary.soldAvg, 48.5);
    assert.equal(summary.median, 48.5);
    assert.equal(summary.excludedOutlierCount, 1);

    // parseBrowseSummaryItems flags outlier even when n === 3
    const browse = parseBrowseSummaryItems([
      { itemId: 'v1|1|0', title: 'Signed Mask A', price: { value: '25.00', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] },
      { itemId: 'v1|2|0', title: 'Signed Mask B', price: { value: '71.99', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] },
      { itemId: 'v1|3|0', title: 'Signed Mask C', price: { value: '8585.85', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] }
    ], { query: 'Signed Mask' });
    assert.equal(browse.stats.valid_count, 2);
    assert.equal(browse.stats.median_landed, 48.5);
    assert.equal(browse.entries[2].is_valid, 0);
    assert.equal(browse.entries[2].exclusion_reason, 'outlier');
  });

  it('blocks applying prices below floor or with negative margin in guard and POST /api/comps', async () => {
    const item = {
      id: 'item-floor-1',
      user_id: USER_ID,
      item_name: 'Signed Jersey',
      true_total_cost: 60,
      est_shipping_cost: 6.95,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      floor_price: 85,
      current_list_price: 120
    };

    const blocked = evaluateApplyPriceGuard({ targetPrice: 50, item });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.belowFloor, true);
    assert.equal(blocked.negativeMargin, true);
    assert.match(blocked.warningMessage, /below item floor/i);

    const allowed = evaluateApplyPriceGuard({ targetPrice: 120, item });
    assert.equal(allowed.blocked, false);
    assert.equal(allowed.allowed, true);

    const db = createMockD1();
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, true_total_cost,
        est_shipping_cost, platform_fee_pct, platform_flat_fee, floor_price, current_list_price
      ) VALUES (?, ?, 'inv-1', 'OP-FL-1', 'Signed Jersey', 'Listed', 60, 6.95, 0.136, 0.40, 85, 120)
    `).run(item.id, USER_ID);
    const token = await createToken({ userId: USER_ID, email: 'jon@test.local' }, JWT_SECRET, 3600);
    const cookie = `auth_token=${token}`;
    const env = { DB: db, JWT_SECRET };

    // Blocked apply_to_item: true -> HTTP 400 and item price untouched
    const badRes = await compsPostHandler({
      request: makeReq('https://x/api/comps', {
        cookie,
        body: { item_id: item.id, comp_1: 50, recommended_list_price: 50, apply_to_item: true }
      }),
      env
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.code, 'PRICE_BELOW_FLOOR_OR_NEGATIVE_MARGIN');
    assert.equal(db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get(item.id).current_list_price, 120);

    // Saving comps without applying remains allowed
    const saveRes = await compsPostHandler({
      request: makeReq('https://x/api/comps', {
        cookie,
        body: { item_id: item.id, comp_1: 50, recommended_list_price: 50, apply_to_item: false }
      }),
      env
    });
    assert.equal(saveRes.status, 200);
  });
});

describe('Tranche 1 #4: Attention stale reconcile run link & superseded metadata', () => {
  it('loads exact historical run_id with superseded_by and attaches superseded_info in getAttentionQueue', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const token = await createToken({ userId: USER_ID, email: 'jon@test.local' }, JWT_SECRET, 3600);
    const cookie = `auth_token=${token}`;

    db._raw.prepare(`
      INSERT INTO sync_reconcile_runs (id, user_id, actor, status, total_items, conflict_count, error_count, started_at, completed_at)
      VALUES
        ('rec_e283', ?, 'jon_ui', 'reviewed', 1, 1, 0, '2026-12-24 10:00:00', '2026-12-24 10:01:00'),
        ('rec_new1', ?, 'jon_ui', 'completed', 1, 0, 0, '2026-12-25 10:00:00', '2026-12-25 10:01:00')
    `).run(USER_ID, USER_ID);
    db._raw.prepare(`
      INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, sku_snapshot, title_snapshot, outcome, apply_status)
      VALUES
        ('ri_old', 'rec_e283', ?, 'item-c1', 'OP-C1', 'Conflict Item', 'conflict', 'pending'),
        ('ri_new', 'rec_new1', ?, 'item-c1', 'OP-C1', 'Conflict Item', 'no_changes', 'no_changes')
    `).run(USER_ID, USER_ID);
    db._raw.prepare(`
      INSERT INTO attention_items (id, user_id, rule, severity, status, fingerprint, title, evidence_json)
      VALUES ('att_rec', ?, 'reconcile_conflict_or_error', 'critical', 'open', 'pipeline:reconcile_conflict_or_error',
        'Latest Reconcile run has 1 conflict(s)', ?)
    `).run(USER_ID, JSON.stringify({ run_id: 'rec_e283', source: 'reconcile', conflict_count: 1 }));

    const histRes = await onRequestGetLatest({
      request: makeReq('https://x/api/ebay/reconcile-runs/latest?run_id=rec_e283', { method: 'GET', cookie }),
      env
    });
    assert.equal(histRes.status, 200);
    const histJson = await histRes.json();
    assert.equal(histJson.run.id, 'rec_e283');
    assert.equal(histJson.is_historical_run, true);
    assert.equal(histJson.groups.conflict.length, 1);
    assert.equal(histJson.superseded_by.id, 'rec_new1');
    assert.equal(histJson.superseded_by.conflicts_resolved, true);

    const invalidRes = await onRequestGetLatest({
      request: makeReq('https://x/api/ebay/reconcile-runs/latest?run_id=bad!id', { method: 'GET', cookie }),
      env
    });
    assert.equal(invalidRes.status, 400);

    const queue = await getAttentionQueue(db, USER_ID);
    const recCard = queue.items.find(i => i.id === 'att_rec');
    assert.ok(recCard?.superseded_info?.superseded);
    assert.equal(recCard.superseded_info.cited_run_id, 'rec_e283');
    assert.equal(recCard.superseded_info.latest_run_id, 'rec_new1');
    assert.equal(recCard.superseded_info.conflicts_resolved, true);
  });
});

describe('Tranche 1 #9: Finance Bridge, VScout copy, Poll Interval bounds, and Webhook flood', () => {
  it('returns HTTP 503 on POST /api/sync/finance when bridge is unconfigured and UI disables Push button', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const token = await createToken({ userId: USER_ID, email: 'jon@test.local' }, JWT_SECRET, 3600);
    const cookie = `auth_token=${token}`;

    const res = await financePostHandler({
      request: makeReq('https://x/api/sync/finance', { cookie, body: {} }),
      env
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'BRIDGE_NOT_CONFIGURED');
    assert.equal(body.bridge_unavailable, true);

    const modalSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/FinanceSyncModal.jsx'), 'utf8');
    assert.ok(modalSrc.includes('isBridgeConfigured'));
    assert.ok(modalSrc.includes('disabled={syncing || loading || !isBridgeConfigured}'));
  });

  it('removes plaintext VScout unlock password from SettingsView and enforces Poll Interval 5-600 with differential upsert', async () => {
    const settingsViewSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/SettingsView.jsx'), 'utf8');
    assert.equal(/password\s+Outpost\b/i.test(settingsViewSrc), false);
    assert.ok(settingsViewSrc.includes('max={MAX_SYNC_INTERVAL_M}'));

    assert.equal(validateSyncIntervalMinutes(5000).ok, false);
    assert.equal(validateSyncIntervalMinutes(0).ok, false);
    assert.equal(validateSyncIntervalMinutes(5).ok, true);
    assert.equal(validateSyncIntervalMinutes(600).ok, true);

    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const token = await createToken({ userId: USER_ID, email: 'jon@test.local' }, JWT_SECRET, 3600);
    const cookie = `auth_token=${token}`;

    // Seed legacy 5000 interval and freshness timestamp
    db._raw.prepare(`
      INSERT INTO outpost_sync_settings (user_id, ebay_auto_sync, ebay_sync_interval_m, last_reconcile_at, last_reconcile_status)
      VALUES (?, 1, 5000, '2026-12-25 12:00:00', 'success')
    `).run(USER_ID);

    const getRes = await syncSettingsGetHandler({
      request: makeReq('https://x/api/sync/settings', { method: 'GET', cookie }),
      env
    });
    const getJson = await getRes.json();
    assert.equal(getJson.settings.ebay_sync_interval_m, 600);
    assert.equal(getJson.settings.interval_clamped, true);

    const badPut = await syncSettingsPutHandler({
      request: makeReq('https://x/api/sync/settings', { method: 'PUT', cookie, body: { ebay_sync_interval_m: 5000 } }),
      env
    });
    assert.equal(badPut.status, 400);

    const goodPut = await syncSettingsPutHandler({
      request: makeReq('https://x/api/sync/settings', { method: 'PUT', cookie, body: { ebay_sync_interval_m: 30 } }),
      env
    });
    assert.equal(goodPut.status, 200);
    const persisted = db._raw.prepare('SELECT ebay_sync_interval_m, last_reconcile_at, last_reconcile_status FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(persisted.ebay_sync_interval_m, 30);
    assert.equal(persisted.last_reconcile_at, '2026-12-25 12:00:00', 'Differential upsert must preserve freshness timestamps');
    assert.equal(persisted.last_reconcile_status, 'success');
  });

  it('logs structured JSON and flags MARKETPLACE_ACCOUNT_DELETION flood with verified-only, duplicate-skip, and dynamic clears_when', async () => {
    assert.equal(WEBHOOK_DELETION_FLOOD_THRESHOLD_15M, 60);
    assert.equal(WEBHOOK_DELETION_FLOOD_THRESHOLD_60M, 200);

    const db = createMockD1();
    const env = { DB: db, JWT_SECRET, EBAY_WEBHOOK_SECRET: WEBHOOK_SECRET };

    // Seed 59 verified events (just below 60/15m threshold) + 10 unverified rejected_replay rows
    for (let i = 0; i < 59; i++) {
      db._raw.prepare(`
        INSERT INTO webhook_events (id, provider, delivery_id, topic, api_version, signature_scheme, verification_status, processing_outcome, http_status, payload_sha256, received_at)
        VALUES (?, 'ebay', ?, 'MARKETPLACE_ACCOUNT_DELETION', 'v1', 'hmac_sha256', 'verified', 'test_notification_ok', 200, ?, datetime('now'))
      `).run(`whk_seed_${i}`, `del_seed_${i}`, `hash_${i}`);
    }
    for (let i = 0; i < 10; i++) {
      db._raw.prepare(`
        INSERT INTO webhook_events (id, provider, delivery_id, topic, api_version, signature_scheme, verification_status, processing_outcome, http_status, payload_sha256, received_at)
        VALUES (?, 'ebay', ?, 'MARKETPLACE_ACCOUNT_DELETION', 'v1', 'hmac_sha256', 'rejected_replay', 'rejected', 401, ?, datetime('now'))
      `).run(`whk_rej_${i}`, `rej_seed_${i}`, `hash_rej_${i}`);
    }

    const makeSignedDeletionPayload = (notificationId) => JSON.stringify({
      metadata: { topic: 'MARKETPLACE_ACCOUNT_DELETION' },
      notification: {
        notificationId,
        eventDate: '2021-03-19T20:43:59.462Z',
        data: { username: 'test_user' }
      }
    });

    // 1. 59 verified + 10 rejected_replay should NOT trigger flood in webhook_events query
    const preFloodRow = db._raw.prepare(`
      SELECT COUNT(*) AS cnt FROM webhook_events
      WHERE provider = 'ebay' AND topic = 'MARKETPLACE_ACCOUNT_DELETION'
        AND verification_status = 'verified' AND received_at >= datetime('now', '-15 minutes')
    `).get();
    assert.equal(preFloodRow.cnt, 59);

    // 2. Deliver 60th verified webhook -> triggers webhook_anomaly_flood with zero secret leakage
    const payloadStr = makeSignedDeletionPayload('notif-flood-test-60');
    const sigBuf = await computeWebhookSignature(payloadStr, WEBHOOK_SECRET);
    const sigHeader = bufferToBase64(sigBuf);

    const capturedLogs = [];
    const origWarn = console.warn;
    console.warn = (...args) => capturedLogs.push(args.join(' '));
    try {
      const whRes = await webhookPostHandler({
        request: makeReq('https://x/api/v1/ebay/webhook', {
          body: payloadStr,
          headers: { 'X-EBAY-SIGNATURE': sigHeader }
        }),
        env,
        isVersionedPath: true
      });
      assert.equal(whRes.status, 200);
    } finally {
      console.warn = origWarn;
    }

    assert.ok(capturedLogs.some(l => l.includes('webhook_anomaly_flood')));
    assert.ok(capturedLogs.every(l => !l.includes(WEBHOOK_SECRET)), 'Secret must never appear in logs');

    // 3. Re-deliver duplicate notificationId -> must skip inline flood query and NOT emit webhook_anomaly_flood
    const dupLogs = [];
    let floodQueryCount = 0;
    const origPrepare = db.prepare.bind(db);
    const spyingDb = {
      ...db,
      prepare(sql) {
        if (/SELECT\s+COUNT\(\*\)\s+AS\s+count_15m/i.test(sql)) {
          floodQueryCount += 1;
        }
        return origPrepare(sql);
      }
    };
    console.warn = (...args) => dupLogs.push(args.join(' '));
    try {
      const dupRes = await webhookPostHandler({
        request: makeReq('https://x/api/v1/ebay/webhook', {
          body: payloadStr,
          headers: { 'X-EBAY-SIGNATURE': sigHeader }
        }),
        env: { ...env, DB: spyingDb },
        isVersionedPath: true
      });
      assert.equal(dupRes.status, 200);
      const dupJson = await dupRes.json();
      assert.equal(dupJson.duplicate, true);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(floodQueryCount, 0, 'Duplicate delivery must skip inline flood query');
    assert.equal(dupLogs.some(l => l.includes('webhook_anomaly_flood')), false);

    // 4. Verify attentionEngine.js SQL filters verified-only and clears_when interpolates constants
    const attentionSrc = fs.readFileSync(path.join(outpostRoot, 'functions/utils/attentionEngine.js'), 'utf8');
    assert.match(attentionSrc, /FROM webhook_events[\s\S]*?verification_status = 'verified'/);
    const webhookSrc = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/webhook.js'), 'utf8');
    assert.match(webhookSrc, /if\s*\(\s*env\?\.DB\s*&&\s*!isDuplicate\s*\)/);
    assert.match(webhookSrc, /FROM webhook_events[\s\S]*?verification_status = 'verified'/);

    // 5. Check webhook-status anomaly_alert uses updated thresholds
    const statusRes = await webhookStatusGetHandler({ env });
    const statusJson = await statusRes.json();
    assert.equal(statusJson.anomaly_alert?.active, true);
    assert.equal(statusJson.anomaly_alert?.code, 'WEBHOOK_ACCOUNT_DELETION_FLOOD');
    assert.equal(statusJson.anomaly_alert?.threshold_15m, 60);
    assert.equal(statusJson.anomaly_alert?.threshold_60m, 200);
    assert.ok(statusJson.anomaly_alert.count_15m >= 60);

    // 6. Check Attention rule #51 fires at >=60/15m or >=200/60m, stays quiet at normal global volume, and interpolates clears_when
    const flooded15 = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookFloodStats: { count_15m: 60, count_60m: 60 }
    });
    const floodFinding15 = flooded15.findings.find(f => f.rule === ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD);
    assert.ok(floodFinding15);
    assert.equal(
      floodFinding15.evidence.clears_when,
      'MARKETPLACE_ACCOUNT_DELETION delivery rate drops below 60 per 15m and 200 per 60m.'
    );
    assert.equal(floodFinding15.evidence.threshold_15m, 60);
    assert.equal(floodFinding15.evidence.threshold_60m, 200);

    const flooded60 = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookFloodStats: { count_15m: 15, count_60m: 200 }
    });
    assert.ok(flooded60.findings.some(f => f.rule === ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD));

    const normalGlobal = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookFloodStats: { count_15m: 28, count_60m: 113 }
    });
    assert.equal(normalGlobal.findings.some(f => f.rule === ATTENTION_RULES.WEBHOOK_ACCOUNT_DELETION_FLOOD), false);

    // 7. Verify rejected_replay-only rows do not cause false positives when verified count < 60
    const unverifiedDb = createMockD1();
    for (let i = 0; i < 55; i++) {
      unverifiedDb._raw.prepare(`
        INSERT INTO webhook_events (id, provider, delivery_id, topic, api_version, signature_scheme, verification_status, processing_outcome, http_status, payload_sha256, received_at)
        VALUES (?, 'ebay', ?, 'MARKETPLACE_ACCOUNT_DELETION', 'v1', 'hmac_sha256', 'verified', 'test_notification_ok', 200, ?, datetime('now'))
      `).run(`whk_v_${i}`, `del_v_${i}`, `hash_v_${i}`);
    }
    for (let i = 0; i < 15; i++) {
      unverifiedDb._raw.prepare(`
        INSERT INTO webhook_events (id, provider, delivery_id, topic, api_version, signature_scheme, verification_status, processing_outcome, http_status, payload_sha256, received_at)
        VALUES (?, 'ebay', ?, 'MARKETPLACE_ACCOUNT_DELETION', 'v1', 'hmac_sha256', 'rejected_replay', 'rejected', 401, ?, datetime('now'))
      `).run(`whk_u_${i}`, `del_u_${i}`, `hash_u_${i}`);
    }
    const unverifiedWarnLogs = [];
    const payload56 = makeSignedDeletionPayload('notif-flood-verified-56');
    const sig56 = bufferToBase64(await computeWebhookSignature(payload56, WEBHOOK_SECRET));
    console.warn = (...args) => unverifiedWarnLogs.push(args.join(' '));
    try {
      const res56 = await webhookPostHandler({
        request: makeReq('https://x/api/v1/ebay/webhook', {
          body: payload56,
          headers: { 'X-EBAY-SIGNATURE': sig56 }
        }),
        env: { ...env, DB: unverifiedDb },
        isVersionedPath: true
      });
      assert.equal(res56.status, 200);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(unverifiedWarnLogs.some(l => l.includes('webhook_anomaly_flood')), false, 'Unverified rows must not inflate verified flood count');
  });
});

describe('MUSE Stage 1 HOLD #1b: Reconcile queue vs Pull Diff condition parity', () => {
  it('never emits Pull: condition when liveInventory.condition is null and buildPullPreview has 0 diffs (Coldplay OP-261116-MGUP)', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET, TOKEN_ENCRYPTION_KEY: ENC_KEY, EBAY_ENV: 'sandbox' };
    const itemId = 'item-coldplay-cond';
    const attrs = { ebay_title: 'Coldplay Signed Vinyl', ebay_description: '<p>Signed</p>' };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        quantity, item_condition, attributes
      ) VALUES (?, ?, 'inv-1', 'OP-261116-MGUP', 'Coldplay Signed Vinyl', 'Listed', 'Active',
        '336900000099', '426900000099', 'OP-261116-MGUP', 79.99, 1, 'Brand New', ?)
    `).run(itemId, USER_ID, JSON.stringify(attrs));

    const outpostBaseline = {
      title: 'Coldplay Signed Vinyl',
      description: '<p>Signed</p>',
      aspects: {},
      category_id: null,
      condition: 'Pre-owned',
      current_list_price: 79.99,
      quantity: 1,
      image_urls: [],
      listing_status: 'Active'
    };
    const ebayBaseline = {
      ...outpostBaseline,
      condition: null
    };
    const pair = await buildSnapshotPair(outpostBaseline, ebayBaseline);
    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        outpost_snapshot_json, ebay_snapshot_json, outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES ('snap-coldplay-1', ?, ?, '336900000099', '426900000099', 'OP-261116-MGUP', ?, ?, ?, ?, ?, ?)
    `).run(
      USER_ID,
      itemId,
      JSON.stringify(pair.outpost_snapshot),
      JSON.stringify(pair.ebay_snapshot),
      JSON.stringify(pair.outpost_field_hashes),
      JSON.stringify(pair.ebay_field_hashes),
      pair.outpost_hash,
      pair.ebay_hash
    );

    const liveCanonical = {
      fetchedAt: '2026-12-25T16:30:00Z',
      stats: { subrequests: 2 },
      rawByListingId: new Map([
        ['336900000099', {
          liveInventory: {
            sku: 'OP-261116-MGUP',
            condition: null,
            availability: { shipToLocationAvailability: { quantity: 1 } },
            product: { title: 'Coldplay Signed Vinyl', description: '<p>Signed</p>', aspects: {}, imageUrls: [] }
          },
          liveOffer: {
            offerId: '426900000099',
            sku: 'OP-261116-MGUP',
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '79.99', currency: 'USD' } },
            listing: { listingId: '336900000099', listingStatus: 'ACTIVE', soldQuantity: 0 }
          },
          activeListing: { listing_id: '336900000099', status: 'Active' },
          offerError: null,
          fetchSource: 'sell_inventory_item_and_offer'
        }]
      ]),
      rawBySku: new Map()
    };

    const run = await executeReconcileInventory(env, USER_ID, {
      preloadedCanonical: liveCanonical,
      preloadedOrders: []
    });
    assert.equal(run.body.counts.pull_available, 0, 'Null eBay condition must never produce Pull: condition');
    assert.equal(run.body.counts.no_changes, 1, 'Item with 0 Pull Diff fields must classify as no_changes');
    const row = run.body.groups.no_changes[0];
    assert.deepEqual(row.field_summary.pull_fields, []);
    assert.equal((row.diff.changed_fields || []).length, 0);
  });

  it('keeps real condition mismatch in both queue pull_fields and buildPullPreview changed_fields', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET, TOKEN_ENCRYPTION_KEY: ENC_KEY, EBAY_ENV: 'sandbox' };
    const itemId = 'item-coldplay-real-cond';
    const attrs = { ebay_title: 'Coldplay Signed Vinyl', ebay_description: '<p>Signed</p>' };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        quantity, item_condition, attributes
      ) VALUES (?, ?, 'inv-1', 'OP-261116-REAL', 'Coldplay Signed Vinyl', 'Listed', 'Active',
        '336900000100', '426900000100', 'OP-261116-REAL', 79.99, 1, 'Brand New', ?)
    `).run(itemId, USER_ID, JSON.stringify(attrs));

    const outpostBaseline = {
      title: 'Coldplay Signed Vinyl',
      description: '<p>Signed</p>',
      aspects: {},
      category_id: null,
      condition: 'Pre-owned',
      current_list_price: 79.99,
      quantity: 1,
      image_urls: [],
      listing_status: 'Active'
    };
    const ebayBaseline = {
      ...outpostBaseline,
      condition: 'USED_GOOD'
    };
    const pair = await buildSnapshotPair(outpostBaseline, ebayBaseline);
    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, user_id, item_id, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        outpost_snapshot_json, ebay_snapshot_json, outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES ('snap-coldplay-2', ?, ?, '336900000100', '426900000100', 'OP-261116-REAL', ?, ?, ?, ?, ?, ?)
    `).run(
      USER_ID,
      itemId,
      JSON.stringify(pair.outpost_snapshot),
      JSON.stringify(pair.ebay_snapshot),
      JSON.stringify(pair.outpost_field_hashes),
      JSON.stringify(pair.ebay_field_hashes),
      pair.outpost_hash,
      pair.ebay_hash
    );

    const liveCanonical = {
      fetchedAt: '2026-12-25T16:30:00Z',
      stats: { subrequests: 2 },
      rawByListingId: new Map([
        ['336900000100', {
          liveInventory: {
            sku: 'OP-261116-REAL',
            condition: 'USED_GOOD',
            availability: { shipToLocationAvailability: { quantity: 1 } },
            product: { title: 'Coldplay Signed Vinyl', description: '<p>Signed</p>', aspects: {}, imageUrls: [] }
          },
          liveOffer: {
            offerId: '426900000100',
            sku: 'OP-261116-REAL',
            status: 'PUBLISHED',
            availableQuantity: 1,
            pricingSummary: { price: { value: '79.99', currency: 'USD' } },
            listing: { listingId: '336900000100', listingStatus: 'ACTIVE', soldQuantity: 0 }
          },
          activeListing: { listing_id: '336900000100', status: 'Active' },
          offerError: null,
          fetchSource: 'sell_inventory_item_and_offer'
        }]
      ]),
      rawBySku: new Map()
    };

    const run = await executeReconcileInventory(env, USER_ID, {
      preloadedCanonical: liveCanonical,
      preloadedOrders: []
    });
    assert.equal(run.body.counts.pull_available, 1);
    const row = run.body.groups.pull_available[0];
    assert.deepEqual(row.field_summary.pull_fields, ['condition']);
    assert.equal(row.diff.changed_fields.some(f => f.field === 'condition'), true);
  });
});

describe('MUSE Stage 1 HOLD #3b: Anchor-aware upper-bound outlier & stale-target Apply guards', () => {
  it('rejects anchor-mismatched Auto-Fetch comps (>5x list_price) even when all comps are extreme', () => {
    const browseAllExtreme = parseBrowseSummaryItems([
      { itemId: 'v1|11|0', title: 'Coldplay Signed Poster', price: { value: '3554.83', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] }
    ], { query: 'Coldplay Signed Poster', anchorPrice: 79.99 });
    assert.equal(browseAllExtreme.stats.valid_count, 0);
    assert.equal(browseAllExtreme.stats.median_landed, null);
    assert.equal(browseAllExtreme.entries[0].is_valid, 0);
    assert.equal(browseAllExtreme.entries[0].exclusion_reason, 'outlier');

    const browseMixed = parseBrowseSummaryItems([
      { itemId: 'v1|12|0', title: 'Coldplay Signed Photo', price: { value: '69.99', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] },
      { itemId: 'v1|13|0', title: 'Coldplay Signed Photo', price: { value: '89.99', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] },
      { itemId: 'v1|14|0', title: 'Coldplay Signed Photo', price: { value: '3554.83', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FREE' }] }
    ], { query: 'Coldplay Signed Photo', anchorPrice: 79.99 });
    assert.equal(browseMixed.stats.valid_count, 2);
    assert.equal(browseMixed.stats.median_landed, 79.99);
    assert.equal(browseMixed.entries[2].is_valid, 0);
    assert.equal(browseMixed.entries[2].exclusion_reason, 'outlier');
  });

  it('blocks stale high target Apply (Jimbo $539.60 vs $48.50 Sold Avg and Coldplay $3,554.83 vs $79.99 list_price) in guard and POST /api/comps', async () => {
    const coldplayGuard = evaluateApplyPriceGuard({
      targetPrice: 3554.83,
      item: { current_list_price: 79.99, true_total_cost: 20, floor_price: 35 }
    });
    assert.equal(coldplayGuard.blocked, true);
    assert.equal(coldplayGuard.outlierBlocked, true);
    assert.equal(coldplayGuard.aboveListAnchor, true);
    assert.equal(coldplayGuard.code, 'PRICE_OUTLIER_GUARD');
    assert.match(coldplayGuard.warningMessage, /extreme upward outlier/i);

    const jimboGuard = evaluateApplyPriceGuard({
      targetPrice: 539.60,
      item: { current_list_price: 200, true_total_cost: 20, floor_price: 35 },
      soldAvg: 48.50,
      median: 48.50
    });
    assert.equal(jimboGuard.blocked, true);
    assert.equal(jimboGuard.outlierBlocked, true);
    assert.equal(jimboGuard.aboveSoldAnchor, true);
    assert.equal(jimboGuard.code, 'PRICE_OUTLIER_GUARD');

    const db = createMockD1();
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, true_total_cost,
        est_shipping_cost, platform_fee_pct, platform_flat_fee, floor_price, current_list_price
      ) VALUES (?, ?, 'inv-1', 'OP-JIMBO-1', 'Jimbo Covert Signed Jersey', 'Listed', 20, 6.95, 0.136, 0.40, 35, 200)
    `).run('item-jimbo-1', USER_ID);
    const token = await createToken({ userId: USER_ID, email: 'jon@test.local' }, JWT_SECRET, 3600);
    const cookie = `auth_token=${token}`;
    const env = { DB: db, JWT_SECRET };

    const res = await compsPostHandler({
      request: makeReq('https://x/api/comps', {
        cookie,
        body: {
          item_id: 'item-jimbo-1',
          comp_1: 25,
          comp_2: 71.99,
          recommended_list_price: 539.60,
          apply_to_item: true
        }
      }),
      env
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.code, 'PRICE_OUTLIER_GUARD');
    assert.equal(
      db._raw.prepare('SELECT current_list_price FROM auction_items WHERE id = ?').get('item-jimbo-1').current_list_price,
      200,
      'auction_items must remain untouched when PRICE_OUTLIER_GUARD blocks Apply'
    );
  });
});
