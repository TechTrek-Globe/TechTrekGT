import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITEM_TYPES,
  ITEM_TYPE_IDS,
  ITEM_TYPE_PROFILES,
  resolveItemType,
  getSchemaFieldsForType,
  getSmartShippingDefault,
  sanitizeItemAttributes,
  computeAddonCost
} from '../functions/utils/itemTypeSchema.js';
import { extractMetadataFromTitle } from '../src/utils/spreadsheetParser.js';
import { onRequestPost as invoicesPost } from '../functions/api/invoices/index.js';
import { onRequestPut as itemPut } from '../functions/api/items/[id].js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { onRequestGet as enrichedGet } from '../functions/api/items/enriched.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) { bound = args; return this; },
        async first() { return db.prepare(sql).get(...bound) || null; },
        async all() { return { results: db.prepare(sql).all(...bound) }; },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        out.push(await s.all().catch(async () => s.run()));
      }
      return out;
    }
  };
}

describe('Phase 2: itemTypeSchema Registry & Helpers', () => {
  test('all 26 item type profiles resolve categories, fields, and shipping defaults', () => {
    assert.equal(ITEM_TYPE_IDS.length, 26);
    for (const id of ITEM_TYPE_IDS) {
      assert.ok(ITEM_TYPE_PROFILES[id], `missing profile ${id}`);
      const groups = getSchemaFieldsForType(id);
      assert.ok(groups.length >= 3, `${id} should have >= 3 field groups`);
    }

    assert.equal(resolveItemType('Jersey', 'Signed Jersey'), ITEM_TYPES.AUTOGRAPHED_APPAREL);
    assert.equal(resolveItemType('Hat / Cap', 'Plain Nike Cap'), ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR);
    assert.equal(resolveItemType('Hat / Cap', 'Signed Masters Cap (JSA)'), ITEM_TYPES.AUTOGRAPHED_APPAREL);
    assert.equal(resolveItemType('Mini Helmet', 'Signed Mini Helmet'), ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT);
    assert.equal(resolveItemType('Guitar', 'Signed Guitar'), ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT);
    assert.equal(resolveItemType('CD / Vinyl', 'Signed Vinyl LP'), ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA);
    assert.equal(resolveItemType('Photo', '8x10 Photo'), ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT);
    assert.equal(resolveItemType('Card', 'PSA 10 Rookie'), ITEM_TYPES.TRADING_CARD_SLAB);
    assert.equal(resolveItemType('Funko Pop', 'Signed Pop JSA'), ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE);
    assert.equal(resolveItemType('Comic Book', 'CGC 9.8 Signed'), ITEM_TYPES.SIGNED_COMIC_BOOK);
    assert.equal(resolveItemType('Electronics', 'Sony Headphones'), ITEM_TYPES.RETAIL_ELECTRONICS);
    assert.equal(resolveItemType('Automotive', 'UTV Windshield'), ITEM_TYPES.RETAIL_AUTOMOTIVE);
    assert.equal(resolveItemType('Power Tools', 'DeWalt Impact Driver'), ITEM_TYPES.RETAIL_TOOLS_HARDWARE);
    assert.equal(resolveItemType('Electronics', 'Sony Headphones', true), ITEM_TYPES.AMAZON_VINE_RETAIL);

    assert.deepEqual(getSmartShippingDefault(ITEM_TYPES.TRADING_CARD_SLAB, 'Card'), { est_shipping_cost: 6.95, weight_oz: 4 });
    assert.deepEqual(getSmartShippingDefault(ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT, 'Bat'), { est_shipping_cost: 14.5, weight_oz: 48 });
    assert.deepEqual(getSmartShippingDefault(ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT, 'Guitar'), { est_shipping_cost: 45.0, weight_oz: 144 });
    assert.deepEqual(getSmartShippingDefault(ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT, 'Photo', 'Framed'), { est_shipping_cost: 18.0, weight_oz: 64 });
  });

  test('sanitizeItemAttributes coerces numbers, trims strings, and rejects negatives', () => {
    const good = sanitizeItemAttributes({
      upc: ' 012345678905 ',
      weight_oz: '18.5',
      addon_auth_cost: '25',
      addon_framing_cost: 45.5
    });
    assert.deepEqual(good.errors, []);
    assert.equal(good.attributes.upc, '012345678905');
    assert.equal(good.attributes.weight_oz, 18.5);
    assert.equal(computeAddonCost(good.attributes), 70.5);

    const bad = sanitizeItemAttributes({ weight_oz: -2, addon_case_cost: -5 });
    assert.equal(bad.errors.length, 2);
  });
});

describe('Phase 2: Title Metadata Extraction Enhancements', () => {
  test('extracts inscription, framing_status, dimensions, and expanded categories', () => {
    const photo = extractMetadataFromTitle('Ari Lehman Signed Friday the 13th 16x20 Custom Framed Photo Inscribed "Jason 1" (Beckett)');
    assert.equal(photo.category, 'Framed Photo');
    assert.equal(photo.dimensions, '16x20');
    assert.equal(photo.framing_status, 'Framed');
    assert.equal(photo.inscription, 'Jason 1');
    assert.equal(photo.authenticator, 'Beckett');
    assert.equal(photo.item_type, ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT);

    assert.equal(extractMetadataFromTitle('Signed Taylor Swift Pickguard').category, 'Pickguard');
    assert.equal(extractMetadataFromTitle('Signed Gibson Acoustic Guitar').category, 'Guitar');
    assert.equal(extractMetadataFromTitle('Signed NFL Mini Helmet').category, 'Mini Helmet');
    assert.equal(extractMetadataFromTitle('Signed NBA Basketball').category, 'Basketball');
    assert.equal(extractMetadataFromTitle('Signed Vinyl LP').category, 'CD / Vinyl');
    assert.equal(extractMetadataFromTitle('Signed 12x12 Album Flat').category, 'Album Flat');
    assert.equal(extractMetadataFromTitle('Signed Remo Drumhead').category, 'Drumhead');
  });
});

describe('Phase 2: Invoices, Items PUT, Batch Import & Enriched API', () => {
  let db;
  let cookie;
  const userId = 'usr-phase2-api';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'phase2@techtrekgt.test', 'hash', 'Phase2', 'user', 0);
    const token = await createToken({ userId, email: 'phase2@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('POST /api/invoices persists buyers_premium, item_type, addon_cost, and logistics attributes', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoice_ref: '5300001',
        description: 'Pristine Auction - Invoice #5300001',
        buyers_premium: 10,
        items: [{
          item_name: 'Derek Harper Signed Jersey (JSA)',
          category: 'Jersey',
          unit_price: 50,
          est_shipping_cost: 7.5,
          weight_oz: 18,
          addon_framing_cost: 40
        }]
      })
    });
    const res = await invoicesPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 201);

    const inv = db._raw.prepare('SELECT buyers_premium FROM auction_invoices WHERE user_id = ?').get(userId);
    const item = db._raw.prepare('SELECT item_type, addon_cost, true_total_cost, attributes FROM auction_items WHERE user_id = ?').get(userId);
    assert.equal(inv.buyers_premium, 10);
    assert.equal(item.item_type, ITEM_TYPES.AUTOGRAPHED_APPAREL);
    assert.equal(item.addon_cost, 40);
    // 50 unit_price + 10 prorated buyers_premium + 40 addon_cost = 100
    assert.equal(item.true_total_cost, 100);
    assert.equal(JSON.parse(item.attributes).weight_oz, 18);
  });

  test('PUT /api/items/:id preserves addon_cost when unit_price changes and updates enriched response', async () => {
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref, buyers_premium) VALUES ('inv-p2', ?, '5300002', 0)`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, item_type, unit_price, addon_cost, true_total_cost, status, attributes, created_at, updated_at) VALUES ('item-p2-1', ?, 'inv-p2', 'Signed Jersey', 'Jersey', 'autographed_apparel', 50, 35, 85, 'Available', '{"addon_auth_cost":35}', datetime('now'), datetime('now'))`).run(userId);

    const putReq = new Request('https://techtrekgt.com/outpost/api/items/item-p2-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        unit_price: 60,
        weight_oz: 20,
        pkg_length_in: 12
      })
    });
    const putRes = await itemPut({ request: putReq, env: { DB: db, JWT_SECRET: SECRET }, params: { id: 'item-p2-1' } });
    assert.equal(putRes.status, 200);

    const row = db._raw.prepare('SELECT addon_cost, true_total_cost, attributes FROM auction_items WHERE id = ?').get('item-p2-1');
    assert.equal(row.addon_cost, 35);
    assert.equal(row.true_total_cost, 95);
    assert.equal(JSON.parse(row.attributes).pkg_length_in, 12);

    const getReq = new Request('https://techtrekgt.com/outpost/api/items/enriched', {
      headers: { Cookie: cookie }
    });
    const getRes = await enrichedGet({ request: getReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(getRes.status, 200);
    const data = await getRes.json();
    assert.equal(data.items[0].item_type, 'autographed_apparel');
    assert.equal(data.items[0].addon_cost, 35);
    assert.equal(data.items[0].weight_oz, 20);
  });

  test('POST /api/import/batch preserves curated item_type and addon_cost on conflict update', async () => {
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-p2-b', ?, '5300003')`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, item_type, addon_cost, unit_price, true_total_cost, status, created_at, updated_at) VALUES ('item-p2-b1', ?, 'inv-p2-b', 'Signed Cap', 'Hat / Cap', 'autographed_apparel', 25, 30, 55, 'Available', datetime('now'), datetime('now'))`).run(userId);

    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoices: [{ id: 'inv-p2-b', invoice_ref: '5300003', buyers_premium: 5 }],
        items: [{ id: 'item-p2-b1', invoice_id: 'inv-p2-b', item_name: 'Plain Cap', category: 'Hat / Cap', unit_price: 30, true_total_cost: 35 }]
      })
    });
    const res = await batchImportPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 200);

    const row = db._raw.prepare('SELECT item_type, addon_cost FROM auction_items WHERE id = ?').get('item-p2-b1');
    assert.equal(row.item_type, 'autographed_apparel');
    assert.equal(row.addon_cost, 25);
  });
});
