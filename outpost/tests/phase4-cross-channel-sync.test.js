import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  onRequestGet as platGet,
  onRequestPost as platPost,
  onRequestDelete as platDelete
} from '../functions/api/items/[id]/platform-listings.js';
import { CLIENT_SETTABLE_ATTR_KEYS } from '../functions/api/items/[id].js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  return {
    _raw: db,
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
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    }
  };
}

describe('Phase 4: Cross-Channel Listing Sync, Per-Channel Drafts & UI Safety', () => {
  let db;
  let cookie;
  const userId = 'usr-phase4-sync';
  const itemId = 'item-phase4-123456';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, token_version)
      VALUES (?, ?, 'hash', 'Phase4 User', 'Active', 1, 1)
    `).run(userId, 'phase4@techtrek.test');
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref)
      VALUES ('inv-p4', ?, 'INV-P4')
    `).run(userId);
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, category, status, unit_price, true_total_cost)
      VALUES (?, ?, 'inv-p4', 'Signed Bears Mini Helmet', 'Mini Helmet', 'Available', 50, 50)
    `).run(itemId, userId);

    const token = await createToken({ userId, email: 'phase4@techtrek.test', tv: 1 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  it('persists manual cross-channel Draft and Listed statuses without requiring external_listing_id', async () => {
    const draftRes = await platPost({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/platform-listings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          platform_name: 'Facebook',
          status: 'Draft'
        })
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(draftRes.status, 200);
    const draftBody = await draftRes.json();
    assert.equal(draftBody.listings.length, 1);
    assert.equal(draftBody.listings[0].platform_name, 'Facebook');
    assert.equal(draftBody.listings[0].status, 'Draft');
    assert.match(draftBody.listings[0].external_listing_id, /^manual-facebook-/);

    const listedRes = await platPost({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/platform-listings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          platform_name: 'Facebook',
          external_listing_id: 'fb-998877',
          listing_url: 'https://www.facebook.com/marketplace/item/998877/',
          status: 'Listed'
        })
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(listedRes.status, 200);
    const listedBody = await listedRes.json();
    assert.equal(listedBody.listings.length, 1);
    assert.equal(listedBody.listings[0].status, 'Listed');
    assert.equal(listedBody.listings[0].external_listing_id, 'fb-998877');

    const getRes = await platGet({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/platform-listings`, {
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.listings.length, 1);

    const delRes = await platDelete({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${itemId}/platform-listings?platform_name=Facebook`, {
        method: 'DELETE',
        headers: { Cookie: cookie }
      }),
      env: { DB: db, JWT_SECRET: SECRET },
      params: { id: itemId }
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.listings.length, 0);
  });

  it('allowlists channel_meta and Phase 3-4 attributes cleanly', () => {
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('channel_meta'));
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('category_id'));
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('shipping_policy'));
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('return_policy'));
  });

  it('verifies zero window.alert calls and zero em dashes across all listing creator components', () => {
    const files = [
      '../src/components/edit/EditTabListing.jsx',
      '../src/components/listing/CrossChannelSyncBar.jsx',
      '../src/components/listing/EbayIntelligenceDrawer.jsx',
      '../src/components/listing/LiveCompsMarginDrawer.jsx',
      '../src/components/listing/ListingDetailsForm.jsx',
      '../src/components/listing/FacebookListingPanel.jsx',
      '../src/components/listing/EbayTitleBuilder.jsx',
      '../src/components/listing/ListingPreviewPane.jsx',
      '../src/components/listing/PlatformQuickCopyPanels.jsx',
      '../src/components/listing/ListingPricingBar.jsx'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.equal(/\bwindow\.alert\b|\balert\(/.test(content), false, `${rel} must not use window.alert`);
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
    }
  });
});
