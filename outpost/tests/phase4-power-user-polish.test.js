import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestPost as bulkUpdatePost } from '../functions/api/items/bulk-update.js';
import { BUILT_IN_SAVED_VIEWS } from '../src/utils/userSettings.js';
import { matchesDataHealthFilter } from '../src/utils/listingReadiness.js';
import { generateAiListingDetails } from '../functions/api/ai/generate-ebay-details.js';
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
      let args = [];
      const stmtObj = {
        bind(...b) { args = b; return stmtObj; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() {
          const info = db.prepare(sql).run(...args);
          return { success: true, meta: { changes: info.changes } };
        }
      };
      return stmtObj;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        out.push(await s.run());
      }
      return out;
    }
  };
}

describe('Phase 4: Bulk Update API & Saved Views', () => {
  let db;
  let cookie;
  const userId = 'usr-p4-test';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'p4@techtrekgt.test', 'hash', 'Phase4Tester', 'user', 0);
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run('usr-other', 'other@techtrekgt.test', 'hash', 'Other', 'user', 0);
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-p4', ?, '5600001')`).run(userId);
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-other', 'usr-other', '5600002')`).run();
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost, created_at, updated_at) VALUES ('item-p4-1', ?, 'inv-p4', 'Signed Ball', 'Baseball', 'Available', 20, 25, datetime('now'), datetime('now'))`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost, created_at, updated_at) VALUES ('item-p4-2', ?, 'inv-p4', 'Signed Helmet', 'Helmet', 'Listed', 50, 60, datetime('now'), datetime('now'))`).run(userId);
    db._raw.prepare(`INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost, created_at, updated_at) VALUES ('item-other', 'usr-other', 'inv-other', 'Other User Item', 'Baseball', 'Available', 10, 12, datetime('now'), datetime('now'))`).run();

    const token = await createToken({ userId, email: 'p4@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('bulk-update updates bin, prep_status, and reprice_locked and skips cross-tenant IDs', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/items/bulk-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        item_ids: ['item-p4-1', 'item-p4-2', 'item-other'],
        patch: { storage_location: 'Bin-B4', prep_status: 'Ready to List', reprice_locked: true }
      })
    });
    const res = await bulkUpdatePost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.updated_count, 2);
    assert.equal(body.skipped_count, 1);

    const row1 = db._raw.prepare('SELECT storage_location, prep_status, reprice_locked FROM auction_items WHERE id = ?').get('item-p4-1');
    assert.equal(row1.storage_location, 'Bin-B4');
    assert.equal(row1.prep_status, 'Ready to List');
    assert.equal(row1.reprice_locked, 1);

    const otherRow = db._raw.prepare('SELECT storage_location FROM auction_items WHERE id = ?').get('item-other');
    assert.equal(otherRow.storage_location, null);
  });

  test('bulk-update rejects Sold status and >100 item_ids', async () => {
    const soldReq = new Request('https://techtrekgt.com/outpost/api/items/bulk-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ item_ids: ['item-p4-1'], patch: { status: 'Sold' } })
    });
    const soldRes = await bulkUpdatePost({ request: soldReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(soldRes.status, 400);

    const manyIds = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    const bigReq = new Request('https://techtrekgt.com/outpost/api/items/bulk-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ item_ids: manyIds, patch: { storage_location: 'Bin-1' } })
    });
    const bigRes = await bulkUpdatePost({ request: bigReq, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(bigRes.status, 400);
  });

  test('BUILT_IN_SAVED_VIEWS exports smart presets including No eBay Link', () => {
    assert.ok(Array.isArray(BUILT_IN_SAVED_VIEWS));
    assert.ok(BUILT_IN_SAVED_VIEWS.length >= 6);
    assert.ok(BUILT_IN_SAVED_VIEWS.every(v => v.id && v.label && v.filters));
    assert.ok(BUILT_IN_SAVED_VIEWS.some(v => v.id === 'no_ebay_link'));
    assert.ok(BUILT_IN_SAVED_VIEWS.some(v => v.id === 'not_ready'));
    assert.equal(BUILT_IN_SAVED_VIEWS.some(v => v.id === 'in_prep'), false);
    assert.equal(matchesDataHealthFilter({ id: '1', ebay_listing_id: null }, 'no_ebay_link'), true);
    assert.equal(matchesDataHealthFilter({ id: '2', ebay_listing_id: '336999000111' }, 'no_ebay_link'), false);
    assert.equal(matchesDataHealthFilter({ id: '3', ebay_listing_id: null, bundle_parent: { ebay_listing_id: '336999000111' } }, 'no_ebay_link'), false);
    assert.equal(matchesDataHealthFilter({ id: '4', image_url: null }, 'not_ready'), true);
  });

  test('generateAiListingDetails passes rich Item Details and bundleItems to Gemini prompt', async () => {
    let capturedBody = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '<div style="background-color:#ffffff;"><p>Mocked</p></div>' }] } }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      const res = await generateAiListingDetails({ GEMINI_API_KEY: 'test-key-123' }, {
        title: 'Signed Venum Trunks',
        athletePerson: 'Raul Rosas Jr.',
        authenticator: 'PSA/DNA',
        certNumber: 'PSA12345',
        framingStatus: 'Unframed',
        inscription: 'El Nino',
        bundleItems: [{ item_name: 'Signed El Nino Glove' }]
      });
      assert.equal(res.success, true);
      const promptText = capturedBody.contents[0].parts[0].text;
      assert.ok(promptText.includes('Raul Rosas Jr.'));
      assert.ok(promptText.includes('PSA/DNA (Cert #PSA12345)'));
      assert.ok(promptText.includes('El Nino'));
      assert.ok(promptText.includes('Signed El Nino Glove'));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
