import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  onRequestGetSummary,
  onRequestGetItem,
  onRequestPutItem,
  onRequestRenewItem,
  onRequestDeleteItem
} from '../functions/api/channels/facebook.js';
import {
  computeFacebookChannelFloor,
  evaluateFacebookListingEconomics,
  evaluateDoubleSellFlags,
  isFacebookRenewalStale,
  validateListingUrl
} from '../functions/utils/facebookChannel.js';
import { computeFacebookChannelMatrix } from '../src/utils/facebookPricing.js';
import { generateFacebookCopy } from '../src/utils/listingCopyGenerator.js';
import { ATTENTION_RULES, evaluateAttentionRules, runAttentionDetection } from '../functions/utils/attentionEngine.js';
import { onRequestGet as enrichedItemsGet } from '../functions/api/items/enriched.js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1(schemaSql = auctionSchema) {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      return {
        _sql: sql,
        _params: boundParams,
        bind(...params) {
          boundParams = params;
          this._params = params;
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
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(stmts) {
      const results = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) {
          if (/^\s*SELECT/i.test(s._sql)) {
            results.push({ results: db.prepare(s._sql).all(...s._params), success: true });
          } else {
            const info = db.prepare(s._sql).run(...s._params);
            results.push({ success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } });
          }
        }
        db.exec('COMMIT');
        return results;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
}

describe('Recommendation #6: Facebook Marketplace Channel Support', () => {
  let db;
  let cookie;
  const userId = 'usr-fb-rec6';
  const itemId = 'item-fb-rec6-1';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, token_version)
      VALUES (?, ?, 'hash', 'FB Test User', 'Active', 1, 1)
    `).run(userId, 'fb-rec6@techtrek.test');
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref)
      VALUES ('inv-fb6', ?, 'INV-FB6')
    `).run(userId);
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, category, status, listing_status,
        ebay_listing_id, unit_price, true_total_cost, current_list_price, est_shipping_cost,
        platform_fee_pct, platform_flat_fee, authenticator, cert_number
      ) VALUES (
        ?, ?, 'inv-fb6', 'OP-261222-FB01', 'Signed Test Jersey', 'Jersey', 'Listed', 'Active',
        '336999888777', 50, 50, 120, 6.95, 0.136, 0.40, 'Beckett', 'B123456'
      )
    `).run(itemId, userId);

    const token = await createToken({ userId, email: 'fb-rec6@techtrek.test', tv: 1 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  it('computes 0% local pickup vs 5% shipped floor and economics accurately', () => {
    const item = { true_total_cost: 50, current_list_price: 100, est_shipping_cost: 7, platform_fee_pct: 0.136, platform_flat_fee: 0.40 };
    assert.equal(computeFacebookChannelFloor(item, { delivery_mode: 'local_pickup' }), 50);
    assert.equal(computeFacebookChannelFloor(item, { delivery_mode: 'shipping', est_shipping_cost: 7 }), 60);

    const econ = evaluateFacebookListingEconomics(item, { list_price: 100, est_shipping_cost: 7 });
    assert.equal(econ.local.fee_pct, 0);
    assert.equal(econ.local.net_proceeds, 100);
    assert.equal(econ.local.net_profit, 50);
    assert.equal(econ.shipped.fee_pct, 0.05);
    assert.equal(econ.shipped.platform_fees, 5);
    assert.equal(econ.shipped.net_proceeds, 88);
    assert.equal(econ.shipped.net_profit, 38);

    const matrix = computeFacebookChannelMatrix(item, { localPrice: 100, estShippingCost: 7 });
    assert.equal(matrix.fbLocal.netProceeds, 100);
    assert.equal(matrix.fbShipped.netProceeds, 88);
    assert.equal(matrix.fbShipped.platformFees, 5);
    assert.ok(matrix.ebay.netProceeds < matrix.fbLocal.netProceeds);
  });

  it('strips eBay HTML from generated Facebook copy and validates listing URLs', () => {
    const copy = generateFacebookCopy({
      item_name: 'Ari Lehman Signed Mask',
      notes: '<div><b>Clean</b> signed mask</div>',
      current_list_price: 60,
      true_total_cost: 20,
      authenticator: 'Beckett',
      cert_number: '1W482933'
    }, { deliveryMode: 'local_pickup', usePhase2Format: true });
    assert.ok(copy.title.length > 0 && copy.title.length <= 80);
    assert.equal(/<div|<b\b|<script/i.test(copy.textBody), false);
    assert.equal(validateListingUrl('https://www.facebook.com/marketplace/item/123456').valid, true);
    assert.equal(validateListingUrl('javascript:alert(1)').valid, false);
  });

  it('supports atomic CRUD, dual-write to auction_item_platform_listings, renew, delete, and sync_audit', async () => {
    // PUT active listing
    const putRes = await onRequestPutItem({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/channels/facebook`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          channel_status: 'active',
          delivery_mode: 'local_and_shipping',
          list_price: 95,
          est_shipping_cost: 7.50,
          listing_url: 'https://www.facebook.com/marketplace/item/1122334455',
          notes: 'Posted on Tuesday'
        })
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.channel_listing.channel_status, 'active');
    assert.equal(putBody.channel_listing.list_price, 95);
    assert.equal(putBody.channel_listing.external_id, 'fb-1122334455');

    // Verify dual-write in auction_item_platform_listings
    const legacyRow = db._raw.prepare(
      'SELECT * FROM auction_item_platform_listings WHERE item_id = ? AND platform_name = ?'
    ).get(itemId, 'Facebook');
    assert.ok(legacyRow);
    assert.equal(legacyRow.status, 'Listed');
    assert.equal(legacyRow.external_listing_id, 'fb-1122334455');

    // Verify eBay fields untouched
    const itemAfter = db._raw.prepare('SELECT ebay_listing_id, listing_status, status FROM auction_items WHERE id = ?').get(itemId);
    assert.equal(itemAfter.ebay_listing_id, '336999888777');
    assert.equal(itemAfter.listing_status, 'Active');
    assert.equal(itemAfter.status, 'Listed');

    // Verify sync_audit logged
    const auditRow = db._raw.prepare(
      'SELECT operation FROM sync_audit WHERE user_id = ? AND item_id = ? ORDER BY created_at DESC LIMIT 1'
    ).get(userId, itemId);
    assert.equal(auditRow.operation, 'facebook_channel_updated');

    // Verify summary endpoint
    const sumRes = await onRequestGetSummary({
      request: new Request('https://techtrekgt.com/outpost/api/channels/facebook/summary', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const sumBody = await sumRes.json();
    assert.equal(sumBody.counts.active, 1);
    assert.equal(sumBody.counts.cross_listed_ebay_fb, 1);
    assert.equal(sumBody.subrequest_count, 0);

    // Renew
    const renewRes = await onRequestRenewItem({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/channels/facebook/renew`, {
        method: 'POST',
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(renewRes.status, 200);
    const renewBody = await renewRes.json();
    assert.equal(renewBody.stale_renew_14d, false);

    // GET single item
    const getRes = await onRequestGetItem({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/channels/facebook`, {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.channel_listing.list_price, 95);

    // DELETE removes both tables atomically
    const delRes = await onRequestDeleteItem({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/channels/facebook`, {
        method: 'DELETE',
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).deleted, true);
    assert.equal(
      db._raw.prepare('SELECT COUNT(*) AS n FROM channel_listings WHERE item_id = ?').get(itemId).n,
      0
    );
    assert.equal(
      db._raw.prepare("SELECT COUNT(*) AS n FROM auction_item_platform_listings WHERE item_id = ? AND platform_name = 'Facebook'").get(itemId).n,
      0
    );
  });

  it('fires bidirectional double-sell Critical alerts with zero duplicate overlap against sold_outpost_active_ebay', () => {
    const nowMs = Date.parse('2026-12-22T20:00:00Z');
    const items = [
      // Case A: Sold in Outpost while FB still active -> triggers cross_list_double_sell_fb_active
      { id: 'itm-sold-fb-live', sku: 'OP-A', item_name: 'Sold Item FB Live', status: 'Sold', listing_status: 'Ended', ebay_listing_id: '111111111111', true_total_cost: 20 },
      // Case B: Sold on FB while eBay still Active (and item.status != 'Sold') -> triggers cross_list_double_sell_ebay_active
      { id: 'itm-fb-sold-ebay-live', sku: 'OP-B', item_name: 'FB Sold eBay Live', status: 'Listed', listing_status: 'Active', ebay_listing_id: '222222222222', true_total_cost: 30 },
      // Case C: Priced below FB local floor + stale > 14d
      { id: 'itm-fb-floor-stale', sku: 'OP-C', item_name: 'Below Floor Stale', status: 'Listed', listing_status: 'Active', ebay_listing_id: '333333333333', true_total_cost: 60 },
      // Case D: Sold in Outpost AND live Active on eBay -> must trigger sold_outpost_active_ebay ONLY (NOT cross_list_double_sell_ebay_active)
      { id: 'itm-both-sold-live', sku: 'OP-D', item_name: 'Both Sold Live', status: 'Sold', listing_status: 'Active', ebay_listing_id: '444444444444', true_total_cost: 25 }
    ];
    const channelListings = [
      { item_id: 'itm-sold-fb-live', channel: 'facebook_marketplace', channel_status: 'active', delivery_mode: 'local_pickup', list_price: 50, posted_at: '2026-12-20 12:00:00' },
      { item_id: 'itm-fb-sold-ebay-live', channel: 'facebook_marketplace', channel_status: 'sold', delivery_mode: 'local_pickup', list_price: 60, sold_price: 55, sold_at: '2026-12-22 10:00:00' },
      { item_id: 'itm-fb-floor-stale', channel: 'facebook_marketplace', channel_status: 'active', delivery_mode: 'local_pickup', list_price: 45, last_renewed_at: '2026-12-01 12:00:00' },
      { item_id: 'itm-both-sold-live', channel: 'facebook_marketplace', channel_status: 'sold', delivery_mode: 'local_pickup', list_price: 50 }
    ];
    const canonical = {
      activeListings: [{ listing_id: '444444444444', status: 'Active', quantity: 1, title: 'Both Sold Live', price: 50 }],
      rawByListingId: new Map(),
      rawBySku: new Map()
    };

    const { findings, evaluatedRules } = evaluateAttentionRules({
      items,
      sales: [],
      canonical,
      channelListings,
      channelListingsTableAvailable: true,
      mode: 'd1_only',
      nowMs
    });

    assert.equal(evaluatedRules.has(ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE), true);
    assert.equal(evaluatedRules.has(ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE), true);
    assert.equal(evaluatedRules.has(ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR), true);
    assert.equal(evaluatedRules.has(ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW), true);

    const fbLiveAlerts = findings.filter(f => f.rule === ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_FB_ACTIVE);
    assert.equal(fbLiveAlerts.length, 1);
    assert.equal(fbLiveAlerts[0].item_id, 'itm-sold-fb-live');
    assert.equal(fbLiveAlerts[0].severity, 'critical');

    const ebayLiveAlerts = findings.filter(f => f.rule === ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE);
    assert.equal(ebayLiveAlerts.length, 1);
    assert.equal(ebayLiveAlerts[0].item_id, 'itm-fb-sold-ebay-live');
    assert.equal(ebayLiveAlerts[0].severity, 'critical');

    // Zero duplicate on Case D
    assert.equal(findings.filter(f => f.rule === ATTENTION_RULES.CROSS_LIST_DOUBLE_SELL_EBAY_ACTIVE && f.item_id === 'itm-both-sold-live').length, 0);

    const belowFloor = findings.filter(f => f.rule === ATTENTION_RULES.FB_LISTING_PRICE_BELOW_FLOOR);
    assert.equal(belowFloor.length, 1);
    assert.equal(belowFloor[0].item_id, 'itm-fb-floor-stale');

    const staleRenew = findings.filter(f => f.rule === ATTENTION_RULES.FB_LISTING_STALE_NEEDS_RENEW);
    assert.equal(staleRenew.length, 1);
    assert.equal(staleRenew[0].evidence.count, 1);

    assert.equal(Object.keys(ATTENTION_RULES).length, 51);
  });

  it('safely handles missing channel_listings table without crashing attentionEngine', async () => {
    const res = await runAttentionDetection({ DB: db }, userId, { mode: 'd1_only', trigger: 'manual' });
    assert.equal(res.subrequest_count, 0);
    assert.equal(Array.isArray(res.errors), true);
  });

  it('filters GET /api/items/enriched?channel=facebook accurately with zero fan-out', async () => {
    // Seed a second active item with no eBay link and no Facebook row
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, category, status, listing_status,
        unit_price, true_total_cost, current_list_price
      ) VALUES (
        'item-fb-rec6-2', ?, 'inv-fb6', 'OP-261222-FB02', 'Unlisted Item', 'Card', 'Available', 'Draft',
        10, 10, 25
      )
    `).run(userId);

    // 1. Empty channel_listings: ?channel=facebook returns 0 items and total 0
    const emptyFbRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched?channel=facebook', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    assert.equal(emptyFbRes.status, 200);
    const emptyFbBody = await emptyFbRes.json();
    assert.equal(emptyFbBody.items.length, 0);
    assert.equal(emptyFbBody.pagination.total, 0);

    // 2. Empty channel_listings: ?channel=cross_listed returns 0 items
    const emptyCrossRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched?channel=cross_listed', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const emptyCrossBody = await emptyCrossRes.json();
    assert.equal(emptyCrossBody.items.length, 0);
    assert.equal(emptyCrossBody.pagination.total, 0);

    // 3. Unfiltered returns both active items with zero fan-out
    const allRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const allBody = await allRes.json();
    assert.equal(allBody.items.length, 2);
    assert.equal(allBody.pagination.total, 2);

    // 4. ?channel=ebay returns only the eBay-linked item
    const ebayRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched?channel=ebay', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const ebayBody = await ebayRes.json();
    assert.equal(ebayBody.items.length, 1);
    assert.equal(ebayBody.items[0].id, itemId);

    // 5. Add one Facebook channel_listings row on itemId and verify ?channel=facebook & cross_listed
    await onRequestPutItem({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/channels/facebook`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          channel_status: 'active',
          delivery_mode: 'local_pickup',
          list_price: 90
        })
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });

    const fbRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched?channel=facebook', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const fbBody = await fbRes.json();
    assert.equal(fbBody.items.length, 1);
    assert.equal(fbBody.pagination.total, 1);
    assert.equal(fbBody.items[0].id, itemId);
    assert.equal(fbBody.items[0].fb_channel_status, 'active');

    const crossRes = await enrichedItemsGet({
      request: new Request('https://techtrekgt.com/outpost/api/items/enriched?channel=cross_listed', {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET }
    });
    const crossBody = await crossRes.json();
    assert.equal(crossBody.items.length, 1);
    assert.equal(crossBody.items[0].id, itemId);
  });

  it('contains zero em dashes in new Rec #6 files', () => {
    const files = [
      '../functions/utils/facebookChannel.js',
      '../functions/api/channels/facebook.js',
      '../src/utils/facebookPricing.js',
      '../src/components/listing/FacebookListingPanel.jsx',
      '../migrations/0028_facebook_channel_listings.sql'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `Found forbidden em dash in ${rel}`);
    }
  });
});
