import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeEbayDescription,
  sanitizeListingHtml,
  stripOffEbayPolicyTriggers,
  wrapEbayFullTemplate,
  generateEbayListingHtml
} from '../src/utils/ebayTemplate.js';
import { generateEbayCopy } from '../src/utils/listingCopyGenerator.js';
import { buildPushPreview, executePushWrite, INVENTORY_DESCRIPTION_MAX_CHARS } from '../functions/utils/syncPreview.js';
import { createEbayListing, reviseEbayListing } from '../functions/api/ebay/tokenHelper.js';

function createMockDb() {
  const rows = {
    audit: [],
    items: new Map()
  };
  return {
    rows,
    prepare(sql) {
      return {
        _sql: sql,
        _args: [],
        bind(...args) {
          this._args = args;
          return this;
        },
        async first() {
          if (/SELECT \* FROM auction_items/i.test(sql)) return rows.items.get(this._args[0]) || null;
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO ebay_sync_audit/i.test(sql)) {
            rows.audit.push({ sql, args: this._args });
          }
          return { meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      return stmts.map(() => ({ meta: { changes: 1 } }));
    }
  };
}

test('sanitizeEbayDescription strips <a href>, keeps safe visible text, drops URL labels', () => {
  const input = [
    '<div style="color: #111111; font-size: 13px;">',
    '<p>Visit <a href="https://techtrekgt.com/shop" target="_blank">Our Store</a> for more.</p>',
    '<p>Verify at <a href="https://www.spenceloa.com/verify?certificateNumber=WA123">https://www.spenceloa.com/verify</a></p>',
    '<p>Also see <a href="https://example.org">example.org</a> and <a href="mailto:hi@techtrekgt.com">hi@techtrekgt.com</a></p>',
    '</div>'
  ].join('\n');

  const out = sanitizeEbayDescription(input);
  assert.equal(/<a\b/i.test(out), false, 'Must strip all <a> tags');
  assert.equal(/href=/i.test(out), false, 'Must strip all href attributes');
  assert.equal(/https?:\/\//i.test(out), false, 'Must strip all http/https URLs');
  assert.equal(/techtrekgt\.com/i.test(out), false, 'Must strip techtrekgt.com');
  assert.equal(/spenceloa\.com/i.test(out), false, 'Must strip spenceloa.com');
  assert.equal(/example\.org/i.test(out), false, 'Must strip example.org');
  assert.equal(/hi@techtrekgt\.com/i.test(out), false, 'Must strip email addresses');
  assert.ok(out.includes('Our Store'), 'Must keep non-URL visible anchor text');
  assert.ok(out.includes('<div style="color: #111111; font-size: 13px;">'), 'Must preserve inline styles');
});

test('sanitizeEbayDescription strips www URLs, bare domains, emails, phone numbers, and off-platform contact strings', () => {
  const input = [
    '<h3 style="color: #f1c15b;">Item Details</h3>',
    '<ul>',
    '<li>Check www.psacard.com/cert/123456 for records.</li>',
    '<li>More info on techtrekgt.com and beckett-authentication.com and coolapp.io and testsite.net</li>',
    '<li>Email seller@example.com or call (555) 123-4567 or 555-987-6543.</li>',
    '<li>Text me at 555-222-3333 or pay via Venmo @handle or Zelle user@bank.org or WhatsApp</li>',
    '<li>Specs: 10.5 in length, 3.5mm jack, Cert #4W782426, Listing 336816268836.</li>',
    '</ul>'
  ].join('\n');

  const out = sanitizeEbayDescription(input);
  assert.equal(/www\./i.test(out), false);
  assert.equal(/psacard\.com/i.test(out), false);
  assert.equal(/techtrekgt\.com/i.test(out), false);
  assert.equal(/beckett-authentication\.com/i.test(out), false);
  assert.equal(/coolapp\.io/i.test(out), false);
  assert.equal(/testsite\.net/i.test(out), false);
  assert.equal(/seller@example\.com/i.test(out), false);
  assert.equal(/555[-.\s]?123[-.\s]?4567/.test(out), false);
  assert.equal(/555[-.\s]?987[-.\s]?6543/.test(out), false);
  assert.equal(/text me at/i.test(out), false);
  assert.equal(/venmo|zelle|whatsapp/i.test(out), false);
  assert.ok(out.includes('<h3 style="color: #f1c15b;">Item Details</h3>'), 'Must preserve heading and style');
  assert.ok(out.includes('10.5 in length'), 'Must preserve decimal measurements');
  assert.ok(out.includes('3.5mm jack'), 'Must preserve numeric specs');
  assert.ok(out.includes('4W782426'), 'Must preserve cert numbers');
  assert.ok(out.includes('336816268836'), 'Must preserve 12-digit listing IDs');
  assert.equal(sanitizeEbayDescription(out), out, 'Sanitizer must be idempotent');
});

test('sanitizeListingHtml preserves i.ebayimg.com <img> while stripping external <img> and vocab URLs', () => {
  const input = [
    '<div vocab="https://schema.org/" typeof="Product" style="max-width: 900px;">',
    '<img src="https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp" alt="">',
    '<img src="https://cdn.example.com/tracker.png" alt="bad">',
    '<p>Clean copy with em\u2014dash.</p>',
    '</div>'
  ].join('\n');

  const out = sanitizeListingHtml(input);
  assert.ok(out.includes('https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp'), 'Must keep eBay EPS img');
  assert.equal(out.includes('https://schema.org/'), false, 'Must strip vocab off-eBay URL');
  assert.equal(out.includes('cdn.example.com'), false, 'Must strip non-eBay img');
  assert.equal(/\u2014|\u2013/.test(out), false, 'Must remove em/en dashes');
  assert.ok(out.includes('typeof="Product"'), 'Must preserve typeof attribute');
});

test('wrapEbayFullTemplate and generateEbayCopy emit zero off-eBay URLs, domains, or <a> links', () => {
  const wrapped = wrapEbayFullTemplate('<p>Hello <a href="https://techtrekgt.com">link</a></p>', {
    storeUrl: 'https://techtrekgt.com/evil',
    storeBannerUrl: 'https://techtrekgt.com/banner.png'
  });
  assert.equal(/<a\b/i.test(wrapped), false);
  assert.equal(/href=/i.test(wrapped), false);
  assert.equal(wrapped.includes('https://schema.org/'), false);
  assert.equal(wrapped.includes('techtrekgt.com'), false);
  assert.equal(wrapped.includes('tt_globetrotter'), false);
  assert.ok(wrapped.includes('https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp'), 'Falls back to default eBay EPS banner');
  assert.ok(wrapped.includes('Browse All Listings'), 'Preserves non-link footer badge text');

  const copy = generateEbayCopy({
    item_name: 'Brock Bowers Signed Georgia Bulldogs Jersey',
    category: 'Sports Memorabilia',
    athlete_person: 'Brock Bowers',
    authenticator: 'JSA',
    cert_number: 'WA123456',
    notes: 'Check https://techtrekgt.com or email test@techtrekgt.com'
  }, { enforcePlatformRules: true });

  assert.equal(/<a\b/i.test(copy.htmlBody), false);
  assert.equal(/techtrekgt\.com/i.test(copy.htmlBody), false);
  assert.equal(/spenceloa\.com/i.test(copy.textBody), false);
  assert.equal(/https?:\/\//i.test(copy.textBody), false);
  assert.equal(/test@techtrekgt\.com/i.test(copy.textBody), false);
  assert.ok(copy.textBody.includes('Verify serial number WA123456 in the JSA online certification database.'));
  assert.equal(stripOffEbayPolicyTriggers(copy.textBody), copy.textBody);
});

test('syncPreview buildPushPreview and executePushWrite sanitize descriptions and preserve 4000-char & weight guards', async () => {
  const db = createMockDb();
  const env = { DB: db, JWT_SECRET: 'test-jwt-secret-1234567890' };
  const item = {
    id: 'item-test-1',
    user_id: 'usr-1',
    item_name: 'Signed Photo',
    status: 'Listed',
    ebay_listing_id: '336816268836',
    ebay_offer_id: 'OFFER-1',
    ebay_inventory_sku: 'OP-260727-RPX6',
    current_list_price: 50,
    quantity: 1,
    attributes: '{}'
  };
  db.rows.items.set(item.id, item);

  const liveInventory = {
    sku: item.ebay_inventory_sku,
    product: { title: 'Signed Photo', description: '<p>Old desc</p>', aspects: {} },
    packageWeightAndSize: { weight: { value: 0, unit: 'POUND' } }
  };
  const liveOffer = {
    offerId: item.ebay_offer_id,
    sku: item.ebay_inventory_sku,
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    listing: { listingId: item.ebay_listing_id, listingStatus: 'ACTIVE', soldQuantity: 0 },
    listingDescription: '<p>Old desc</p>',
    pricingSummary: { price: { currency: 'USD', value: '50.00' } }
  };

  const dirtyLongDescription = `<p>Buy more at <a href="https://techtrekgt.com">TechTrek</a> or www.psacard.com (email hi@techtrekgt.com)</p>${'x'.repeat(INVENTORY_DESCRIPTION_MAX_CHARS + 50)}`;

  const preview = await buildPushPreview({
    env,
    userId: 'usr-1',
    actor: 'muse_api',
    item,
    liveInventory,
    liveOffer,
    patch: { description: dirtyLongDescription }
  });

  const descField = preview.fields.find(f => f.field === 'description');
  assert.ok(descField, 'Description field must be in preview');
  assert.equal(/<a\b|href=|techtrekgt\.com|psacard\.com|hi@techtrekgt\.com/i.test(descField.proposed_value), false);
  assert.ok(preview.warnings.some(w => w.code === 'EBAY_DESCRIPTION_SANITIZED'), 'Must emit sanitization warning');
  assert.equal(descField.meta.inventory_description_skipped, true, 'Must preserve 4,000-char product.description guard');
  assert.equal(preview.revise_diff.inventory_weight_dropped, true, 'Must preserve non-positive weight guard');

  const capturedWrites = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'PUT' || method === 'POST') {
      capturedWrites.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : null });
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await executePushWrite({
      env,
      userId: 'usr-1',
      actor: 'muse_api',
      item,
      accessToken: 'fake-token',
      liveInventory,
      liveOffer,
      ebayListingId: item.ebay_listing_id,
      ebayOfferId: item.ebay_offer_id,
      ebayInventorySku: item.ebay_inventory_sku,
      selectedFields: ['description'],
      patch: { description: dirtyLongDescription },
      previewToken: preview.preview_token,
      payloadHash: preview.payload_hash,
      route: '/api/ebay/revise-item',
      operation: 'push_to_ebay'
    });
    assert.equal(result.ok, true, `executePushWrite failed: ${JSON.stringify(result)}`);
    const invWrite = capturedWrites.find(w => w.url.includes('/inventory_item/'));
    const offerWrite = capturedWrites.find(w => w.url.includes('/offer/'));
    assert.ok(invWrite, 'Inventory write executed');
    assert.ok(offerWrite, 'Offer write executed');
    assert.equal(invWrite.body.product.description, undefined, '4,000-char guard skipped product.description');
    assert.equal(invWrite.body.packageWeightAndSize.weight, undefined, 'Non-positive weight dropped');
    assert.equal(/<a\b|href=|techtrekgt\.com|psacard\.com|hi@techtrekgt\.com/i.test(offerWrite.body.listingDescription), false, 'Offer listingDescription sanitized');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('createEbayListing and reviseEbayListing sanitize product.description and listingDescription', async () => {
  const dirtyHtml = '<div><p>Authentic item. Visit <a href="https://techtrekgt.com">Store</a> or www.spenceloa.com/verify or email a@b.com</p></div>';
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'PUT' || method === 'POST') {
      captured.push({ url: u, method, body: init.body ? JSON.parse(init.body) : null });
    }
    if (u.includes('/sell/account/v1/fulfillment_policy')) {
      return new Response(JSON.stringify({ fulfillmentPolicies: [{ fulfillmentPolicyId: 'FP1', name: 'Ship', categoryTypes: [{ default: true }] }] }), { status: 200 });
    }
    if (u.includes('/sell/account/v1/return_policy')) {
      return new Response(JSON.stringify({ returnPolicies: [{ returnPolicyId: 'RP1', name: 'Ret', categoryTypes: [{ default: true }] }] }), { status: 200 });
    }
    if (u.includes('/sell/account/v1/payment_policy')) {
      return new Response(JSON.stringify({ paymentPolicies: [{ paymentPolicyId: 'PP1', name: 'Pay', categoryTypes: [{ default: true }] }] }), { status: 200 });
    }
    if (u.includes('/sell/inventory/v1/location/')) {
      return new Response(JSON.stringify({ merchantLocationKey: 'outpost-default', merchantLocationStatus: 'ENABLED' }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/sell/inventory/v1/offer?sku=OP-NEW-1')) {
      return new Response(JSON.stringify({ offers: [] }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/sell/inventory/v1/offer?sku=')) {
      return new Response(JSON.stringify({ offers: [{ offerId: 'OFFER-1', sku: 'OP-TEST-1', listing: { listingId: '1234567890' } }] }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/sell/inventory/v1/inventory_item/OP-TEST-1')) {
      return new Response(JSON.stringify({ sku: 'OP-TEST-1', product: { title: 'Test', description: 'Old', aspects: {} } }), { status: 200 });
    }
    if (method === 'POST' && u.endsWith('/sell/inventory/v1/offer')) {
      return new Response(JSON.stringify({ offerId: 'OFFER-NEW' }), { status: 201 });
    }
    if (method === 'POST' && u.includes('/publish')) {
      return new Response(JSON.stringify({ listingId: '9999999999' }), { status: 200 });
    }
    return new Response(method === 'PUT' ? null : '{}', { status: method === 'PUT' ? 204 : 200 });
  };

  try {
    await createEbayListing({ EBAY_ENV: 'sandbox' }, 'fake-token', {
      title: 'Test Signed Item',
      price: 49.99,
      sku: 'OP-NEW-1',
      categoryId: '212',
      imageUrl: 'https://i.ebayimg.com/images/g/abc/s-l1600.jpg',
      descriptionHtml: dirtyHtml
    });
    const createInv = captured.find(c => c.method === 'PUT' && c.url.includes('/inventory_item/OP-NEW-1'));
    const createOffer = captured.find(c => c.method === 'POST' && c.url.endsWith('/sell/inventory/v1/offer'));
    assert.ok(createInv && createOffer);
    assert.equal(/<a\b|href=|techtrekgt\.com|spenceloa\.com|a@b\.com/i.test(createInv.body.product.description), false);
    assert.equal(/<a\b|href=|techtrekgt\.com|spenceloa\.com|a@b\.com/i.test(createOffer.body.listingDescription), false);

    captured.length = 0;
    await reviseEbayListing({ EBAY_ENV: 'sandbox' }, 'fake-token', '1234567890', {
      sku: 'OP-TEST-1',
      descriptionHtml: dirtyHtml
    });
    const revInv = captured.find(c => c.method === 'PUT' && c.url.includes('/inventory_item/OP-TEST-1'));
    const revOffer = captured.find(c => c.method === 'PUT' && c.url.includes('/offer/OFFER-1'));
    assert.ok(revInv && revOffer);
    assert.equal(/<a\b|href=|techtrekgt\.com|spenceloa\.com|a@b\.com/i.test(revInv.body.product.description), false);
    assert.equal(/<a\b|href=|techtrekgt\.com|spenceloa\.com|a@b\.com/i.test(revOffer.body.listingDescription), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('generateEbayListingHtml produces clean policy-safe output with inline styles intact', () => {
  const html = generateEbayListingHtml({
    item_name: 'Sample Autographed Mini Helmet',
    description: 'Clean piece from techtrekgt.com - contact me at 555-111-2222 or hi@techtrekgt.com',
    condition: 'Like New',
    authenticator: 'JSA',
    cert_number: 'WA123456'
  });
  assert.equal(/<a\b|href=|techtrekgt\.com|555-111-2222|hi@techtrekgt\.com/i.test(html), false);
  assert.ok(html.includes('background-color: #111111'));
  assert.ok(html.includes('Verify serial number WA123456 directly in the JSA online certification database.'));
});

// --- Merged from description-push-drift-fix.test.js ---
import { describe as dpdDescribe, test as dpdTest } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer as dpdCreateServer } from 'vite';
import react from '@vitejs/plugin-react';
import { canonicalizeSyncFieldName, buildDynamicSyncHeaderSummary } from '../functions/utils/syncModel.js';
import { extractPushPatchFromBody, buildPushPreview as dpdBuildPushPreview } from '../functions/utils/syncPreview.js';
import { normalizeDescriptionForSnapshot, valuesEqualNormalized, buildSideSnapshot, compareThreeWay, computeDescriptionSyncStatus } from '../functions/utils/syncSnapshot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

function buildPaddedHtml(base, targetLen) {
  const filler = '<span>Authentic Edmonton Oilers puck memorabilia detail.</span>';
  let out = base;
  while (out.length < targetLen) out += filler;
  return out.slice(0, targetLen - 6) + '</div>';
}

const OUTPOST_6138 = buildPaddedHtml(
  '<div typeof="Product" style="max-width:900px;background-color:#ffffff;color:#111111;"><p>Bill Ranford Signed Edmonton Oilers Hockey Puck</p>',
  6138
);
const EBAY_10340 = buildPaddedHtml(
  '<div style="width:100%;font-family:Arial,sans-serif;" data-darkreader-inline-border-bottom=""><p>Legacy Template Bill Ranford Puck</p>',
  10340
);

function makeItemFixture(overrides = {}) {
  return {
    id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
    user_id: 'usr-test-1',
    sku: 'OP-260727-RPX6',
    item_name: 'Bill Ranford Signed Puck',
    status: 'Listed',
    listing_status: 'Active',
    ebay_listing_id: '336816268836',
    ebay_offer_id: '426196894099',
    ebay_inventory_sku: 'OP-260727-RPX6',
    current_list_price: 69.99,
    buyer_shipping_cost: 6.95,
    quantity: 1,
    item_condition: 'New',
    cert_number: 'COJO123',
    authenticator: 'COJO',
    attributes: JSON.stringify({
      ebay_title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
      ebay_description: OUTPOST_6138,
      ebay_aspects: {
        Sport: ['Hockey-NHL'],
        Team: ['Edmonton Oilers'],
        'Player/Athlete': ['Bill Ranford']
      },
      category_id: '261068'
    }),
    ...overrides
  };
}

function makeLiveState({ description = EBAY_10340, aspects = null } = {}) {
  return {
    liveInventory: {
      sku: 'OP-260727-RPX6',
      condition: 'NEW',
      product: {
        title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
        description,
        aspects: aspects || {
          Sport: ['Hockey-NHL'],
          Team: ['Edmonton Oilers']
        },
        imageUrls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg']
      },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    },
    liveOffer: {
      offerId: '426196894099',
      sku: 'OP-260727-RPX6',
      categoryId: '261068',
      status: 'PUBLISHED',
      availableQuantity: 1,
      listingDescription: description,
      pricingSummary: { price: { value: '69.99', currency: 'USD' } },
      listing: { listingId: '336816268836', listingStatus: 'ACTIVE', soldQuantity: 0 }
    }
  };
}

const dummyEnv = {
  DB: null,
  JWT_SECRET: 'test-jwt-secret-desc-drift-32-bytes-ok!!!!'
};

dpdDescribe('Description push drift fix', () => {
  dpdTest('canonicalizes description_html alias and validates conflicts', () => {
    assert.equal(canonicalizeSyncFieldName('description_html'), 'description');

    const viaAlias = extractPushPatchFromBody({
      patch: { description_html: OUTPOST_6138 }
    });
    assert.equal(viaAlias.ok, true);
    assert.equal(viaAlias.patch.description, OUTPOST_6138);

    const viaCanon = extractPushPatchFromBody({
      patch: { description: OUTPOST_6138 }
    });
    assert.equal(viaCanon.ok, true);
    assert.equal(viaCanon.patch.description, OUTPOST_6138);

    const conflict = extractPushPatchFromBody({
      patch: { description: '<div>A</div>', description_html: '<div>B</div>' }
    });
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /Conflicting values/);

    const withReplace = extractPushPatchFromBody({
      patch: { description_html: '<div>A</div>', description_replace: [{ find: 'A', replace: 'B' }] }
    });
    assert.equal(withReplace.ok, false);
    assert.match(withReplace.error, /not both/);
  });

  dpdTest('buildPushPreview flags 6,138 vs 10,340 char description changed=true for description, description_html, and implicit push', async () => {
    const item = makeItemFixture();
    const { liveInventory, liveOffer } = makeLiveState({ description: EBAY_10340 });

    const cases = [
      {
        name: 'explicit description',
        patch: extractPushPatchFromBody({
          patch: {
            title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
            description: OUTPOST_6138,
            aspects: { 'Player/Athlete': ['Bill Ranford'] }
          }
        }).patch
      },
      {
        name: 'explicit description_html alias',
        patch: extractPushPatchFromBody({
          patch: {
            title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
            description_html: OUTPOST_6138,
            aspects: { 'Player/Athlete': ['Bill Ranford'] }
          }
        }).patch
      },
      {
        name: 'implicit empty patch',
        patch: {}
      }
    ];

    for (const tc of cases) {
      const preview = await dpdBuildPushPreview({
        env: dummyEnv,
        userId: 'usr-test-1',
        actor: 'ui',
        item,
        liveInventory,
        liveOffer,
        patch: tc.patch
      });

      const descField = preview.fields.find(f => f.field === 'description');
      const aspField = preview.fields.find(f => f.field === 'aspects');
      assert.ok(descField, `${tc.name}: description field must exist`);
      assert.equal(descField.changed, true, `${tc.name}: description must have changed=true`);
      // AI-008 Issue 6: 10,340 -> 6,138 plain-text drop triggers material downgrade guard (default unchecked)
      assert.equal(descField.default_selected, false, `${tc.name}: description must default unchecked on material downgrade`);
      assert.ok(preview.warnings.some(w => w.code === 'DESCRIPTION_MATERIAL_DOWNGRADE'), `${tc.name}: expected DESCRIPTION_MATERIAL_DOWNGRADE warning`);
      assert.ok(preview.changed_fields.some(f => f.field === 'description'), `${tc.name}: description must be in changed_fields`);
      assert.ok(!preview.unchanged_fields.some(f => f.field === 'description'), `${tc.name}: description must not be in unchanged_fields`);
      assert.equal(aspField.changed, true, `${tc.name}: aspects must have changed=true`);
      assert.equal(preview.changed_count, 2, `${tc.name}: expected 2 changed fields`);
      assert.equal(preview.no_changes, false);

      // Protected fields stay unselected by default
      for (const prot of ['current_list_price', 'quantity', 'buyer_shipping_cost', 'image_urls']) {
        const pf = preview.fields.find(f => f.field === prot);
        assert.equal(pf?.default_selected, false, `${tc.name}: protected field ${prot} must stay unchecked`);
      }

      const headline = buildDynamicSyncHeaderSummary({
        direction: 'push',
        listingId: '336816268836',
        selectedFields: ['description', 'aspects'],
        changedFields: preview.changed_fields
      });
      assert.equal(headline, 'Push to eBay: 2 fields (Description, Item Specifics (Aspects)) on listing 336816268836 will change.');
    }
  });

  dpdTest('normalization equivalence ignores entities and whitespace while preserving baseline hash semantics', async () => {
    const a = '<div>  Bill&nbsp;&amp;\n  Ranford&#39;s   &quot;Puck&quot;  </div>\r\n  <p>Oilers</p>';
    const b = '<div>Bill & Ranford\'s "Puck"</div><p>Oilers</p>';
    assert.equal(normalizeDescriptionForSnapshot(a), normalizeDescriptionForSnapshot(b));
    assert.equal(valuesEqualNormalized('description', a, b), true);

    // Explicit push preview agrees with normalization (no false diff on whitespace/entity-only changes)
    const item = makeItemFixture({
      attributes: JSON.stringify({
        ebay_title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
        ebay_description: a,
        ebay_aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
        category_id: '261068'
      })
    });
    const { liveInventory, liveOffer } = makeLiveState({
      description: b,
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] }
    });
    const preview = await dpdBuildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'ui',
      item,
      liveInventory,
      liveOffer,
      patch: { description: a }
    });
    assert.equal(preview.changed_fields.length, 0);
    assert.equal(preview.no_changes, true);
    const headline = buildDynamicSyncHeaderSummary({
      direction: 'push',
      listingId: '336816268836',
      selectedFields: preview.selected_fields_default,
      changedFields: preview.changed_fields
    });
    assert.equal(headline, 'Push to eBay: Already in sync - 0 field differences on listing 336816268836.');

    // Baseline hash semantics preserved: distinct raw template attributes (typeof, attr order) stay distinct
    const withTypeof = '<div typeof="Product" style="color:#111;"><p>Hello</p></div>';
    const withoutTypeof = '<div style="color:#111;"><p>Hello</p></div>';
    assert.equal(valuesEqualNormalized('description', withTypeof, withoutTypeof), false);

    const attrOrderA = '<div class="a" style="color:#111;"><p>Hello</p></div>';
    const attrOrderB = '<div style="color:#111;" class="a"><p>Hello</p></div>';
    assert.equal(valuesEqualNormalized('description', attrOrderA, attrOrderB), false);

    // 6,138 vs 10,340 char template shape always differs
    assert.equal(valuesEqualNormalized('description', OUTPOST_6138, EBAY_10340), false);
  });

  dpdTest('compareThreeWay classifies description drift as push_available or conflict', async () => {
    const baseState = {
      title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
      description: EBAY_10340,
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
      category_id: '261068',
      condition: 'NEW',
      current_list_price: 69.99,
      quantity: 1,
      image_urls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg'],
      listing_status: 'active',
      cert_number: 'COJO123',
      authenticator: 'COJO'
    };
    const baseline = await buildSideSnapshot(baseState);
    const snapshotRow = {
      ebay_listing_id: '336816268836',
      ebay_inventory_sku: 'OP-260727-RPX6',
      outpost_snapshot_json: JSON.stringify(baseline.snapshot),
      ebay_snapshot_json: JSON.stringify(baseline.snapshot),
      outpost_field_hashes_json: JSON.stringify(baseline.fieldHashes),
      ebay_field_hashes_json: JSON.stringify(baseline.fieldHashes)
    };
    const item = makeItemFixture();

    const pushRes = await compareThreeWay(
      snapshotRow,
      item,
      { ...baseState, description: OUTPOST_6138 },
      baseState
    );
    assert.equal(pushRes.outcome, 'push_available');
    assert.deepEqual(pushRes.field_summary.push_fields, ['description']);

    const conflictRes = await compareThreeWay(
      snapshotRow,
      item,
      { ...baseState, description: OUTPOST_6138 },
      { ...baseState, description: `${EBAY_10340}<p>Edited on eBay</p>` }
    );
    assert.equal(conflictRes.outcome, 'conflict');
    assert.deepEqual(conflictRes.field_summary.conflict_fields, ['description']);
  });

  dpdTest('computeDescriptionSyncStatus matches normalized baseline equality', () => {
    const item = makeItemFixture();
    const differs = computeDescriptionSyncStatus(
      item,
      { description: EBAY_10340 },
      { last_advanced_at: '2026-12-26 15:36:47' }
    );
    assert.equal(differs.status, 'differs');
    assert.equal(differs.outpost_length, 6138);
    assert.equal(differs.ebay_length, 10340);

    const inSync = computeDescriptionSyncStatus(
      item,
      { description: OUTPOST_6138.replace(/></g, '>\n<') },
      { last_advanced_at: '2026-12-26 16:00:00' }
    );
    assert.equal(inSync.status, 'in_sync');

    const unknown = computeDescriptionSyncStatus(item, null, null);
    assert.equal(unknown.status, 'unknown');
  });

  dpdTest('SSR renders description drift indicators across Details, Readiness, and Listing tabs', async () => {
    const vite = await dpdCreateServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditTabDetails } = await vite.ssrLoadModule('/src/components/edit/EditTabDetails.jsx');
      const { CompletenessBreakdownCard } = await vite.ssrLoadModule('/src/components/comps/CompletenessBreakdownCard.jsx');
      const { EditTabFinancials } = await vite.ssrLoadModule('/src/components/edit/EditTabFinancials.jsx');

      const item = makeItemFixture();
      const form = {
        ...item,
        platform: 'eBay',
        ebay_listing_id: '336816268836',
        ebay_offer_id: '426196894099',
        current_list_price: '69.99',
        est_shipping_cost: '6.95',
        target_margin_pct: '20',
        platform_fee_pct: '13.25',
        platform_flat_fee: '0.40'
      };
      const completeness = {
        score: 90,
        grade: 'Excellent',
        max_raw_points: 100,
        categories: [
          { key: 'description', label: 'Description', earned: 10, max: 10, deductions: [] }
        ],
        ops_checklist: { storage_location_enabled: true, storage_location_set: true },
        photo_count: 4,
        photo_source: 'ebay_snapshot'
      };

      const detailsDiffers = renderToString(
        React.createElement(EditTabDetails, {
          form,
          updateField: () => {},
          allCategories: [],
          item,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 },
          onReviewPush: () => {}
        })
      );
      assert.ok(detailsDiffers.includes('Differs from eBay'));
      assert.ok(detailsDiffers.includes('Review push'));

      const stripComments = (s) => s.replace(/<!--\s*-->/g, '');
      const readinessDiffers = stripComments(renderToString(
        React.createElement(CompletenessBreakdownCard, {
          completeness,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 }
        })
      ));
      assert.ok(readinessDiffers.includes('Differs from eBay'));
      assert.ok(readinessDiffers.includes('10/10'), 'Description completeness score must remain 10/10');

      const readinessInSync = stripComments(renderToString(
        React.createElement(CompletenessBreakdownCard, {
          completeness,
          descriptionSync: { status: 'in_sync', outpost_length: 6138, ebay_length: 6138 }
        })
      ));
      assert.ok(readinessInSync.includes('In sync'));
      assert.ok(readinessInSync.includes('10/10'));

      const listingDiffers = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 },
          onReviewPush: () => {}
        })
      ));
      assert.ok(listingDiffers.includes('Differs from eBay'));
      assert.ok(listingDiffers.includes('Review push'));

      const listingInSync = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'in_sync', outpost_length: 6138, ebay_length: 6138 },
          onReviewPush: () => {}
        })
      ));
      assert.ok(listingInSync.includes('In sync'));
      assert.ok(listingInSync.includes('Review push'));
    } finally {
      await vite.close();
    }
  });
});
