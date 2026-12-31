import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEbayTitleVariations,
  extractTitleTokenChips,
  lintEbayTitle,
  EBAY_TITLE_MAX_UTF16,
  EBAY_TITLE_SHORT_MOBILE_MAX
} from '../src/utils/ebayTitleBuilder.js';
import { computeFacebookLocalPricing } from '../src/utils/facebookPricing.js';
import {
  generateEbayListingHtml,
  wrapEbayFullTemplate,
  sanitizeListingHtml,
  scrubCustomJerseyClaims
} from '../src/utils/ebayTemplate.js';
import { generateFacebookCopy, generateEbayCopy } from '../src/utils/listingCopyGenerator.js';
import { computeUtf16Length } from '../src/utils/platformListingRules.js';
import { resolveListingFormConfig } from '../src/utils/listingFormConfig.js';
import { ITEM_TYPES } from '../src/utils/itemCategories.js';

const MEMORABILIA_ITEM = {
  item_name: 'Brock Bowers Signed Black Georgia Bulldogs Custom Stitched Jersey',
  category: 'Sports Memorabilia',
  product_type: 'Custom Stitched Jersey',
  athlete_person: 'Brock Bowers',
  team_or_band: 'Georgia Bulldogs',
  sport_genre: 'Football',
  authenticator: 'JSA',
  cert_number: 'WA123456',
  inscription: 'Go Dawgs',
  brand: 'Nike',
  size: 'XL',
  is_wearable: true,
  is_custom_jersey: true,
  true_total_cost: 65,
  current_list_price: 220,
  est_shipping_cost: 6.95,
  platform_fee_pct: 0.136,
  platform_flat_fee: 0.40
};

const PICKGUARD_GUITAR_ITEM = {
  item_name: 'Taylor Swift Signed Pickguard Display Acoustic Guitar',
  category: 'Music Memorabilia',
  product_type: 'Signed Pickguard Display Guitar',
  athlete_person: 'Taylor Swift',
  authenticator: 'Beckett',
  cert_number: 'B998877',
  brand: 'Fender',
  is_pickguard_guitar: true,
  true_total_cost: 150,
  current_list_price: 550
};

test('Phase 2: eBay SEO Title Builder variations respect <= 80 UTF-16 budget and mobile <= 62 chars', () => {
  const variations = buildEbayTitleVariations(MEMORABILIA_ITEM);
  assert.equal(variations.length, 3);

  for (const v of variations) {
    assert.ok(v.utf16Length > 0 && v.utf16Length <= EBAY_TITLE_MAX_UTF16, `${v.id} exceeds 80 UTF-16: ${v.title}`);
    assert.equal(computeUtf16Length(v.title), v.utf16Length);
    assert.equal(/\bNike\b/i.test(v.title), false, 'Custom jersey variation must scrub Nike');
    assert.equal(/\u2014|\u2013/.test(v.title), false, 'Variation must have zero em/en dashes');
  }

  const shortMobile = variations.find(v => v.id === 'short_mobile');
  assert.ok(shortMobile.utf16Length <= EBAY_TITLE_SHORT_MOBILE_MAX, `Short mobile length ${shortMobile.utf16Length} > 62`);

  const collector = variations.find(v => v.id === 'collector');
  assert.ok(collector.title.startsWith('Brock Bowers'), 'Collector preset leads with signer');
  assert.ok(collector.title.includes('JSA'), 'Collector preset highlights authenticator');
});

test('Phase 2: eBay Title Linter detects policy violations and preserves multi-word signer names', () => {
  const cleanLint = lintEbayTitle('Brock Bowers Signed Georgia Bulldogs Custom Jersey XL JSA COA 🏈', MEMORABILIA_ITEM);
  assert.equal(cleanLint.passed, true);
  assert.equal(cleanLint.errors.length, 0);

  const dirtyLint = lintEbayTitle(
    'WOW L@@K Nike Brock Bowers Custom Jersey Size:XL Coach\'s Corner \u2014 Lot #12345 🔥',
    MEMORABILIA_ITEM
  );
  assert.equal(dirtyLint.passed, false);
  assert.ok(dirtyLint.errors.some(e => /Blocked emoji/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /hype\/spam/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /Banned COA/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /protected brand/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /Size:/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /em\/en dash/i.test(e)));
  assert.ok(dirtyLint.errors.some(e => /Lot\/Item/i.test(e)));

  // Preserve "Taylor Swift" on display guitar while still flagging "Fender"
  const swiftClean = lintEbayTitle('Taylor Swift Signed Pickguard Display Acoustic Guitar Beckett BAS 🎸', PICKGUARD_GUITAR_ITEM);
  assert.equal(swiftClean.passed, true);

  const swiftFender = lintEbayTitle('Taylor Swift Signed Fender Pickguard Display Guitar Beckett BAS 🎸', PICKGUARD_GUITAR_ITEM);
  assert.equal(swiftFender.passed, false);
  assert.ok(swiftFender.errors.some(e => /protected guitar brand/i.test(e)));

  const chips = extractTitleTokenChips(MEMORABILIA_ITEM);
  assert.ok(chips.some(c => c.token === 'Brock Bowers'));
  assert.ok(chips.some(c => c.token === 'XL'));
  assert.ok(chips.some(c => c.token === '#WA123456'));
});

test('Phase 2: Upgraded eBay template preserves delimiters, sanitizes XSS/em dashes, and uses responsive <375px footer', () => {
  const copy = generateEbayCopy(MEMORABILIA_ITEM, { enforcePlatformRules: true });
  assert.ok(copy.htmlBody.includes('ADD LISTING INFO HERE'), 'Preserves ADD delimiter');
  assert.ok(copy.htmlBody.includes('END LISTING INFO HERE'), 'Preserves END delimiter');
  assert.ok(copy.htmlBody.includes('alt=""'), 'Preserves empty alt="" on banner img');
  assert.ok(copy.htmlBody.includes('TechTrek Outpost'), 'Includes fallback store header text');
  assert.ok(copy.htmlBody.includes('Browse All Listings'), 'Includes footer CTA');
  assert.ok(copy.insertHtml.includes('Condition Highlights'), 'Includes Condition Highlights callout');
  assert.equal(copy.htmlBody.includes('<table role="presentation"'), false, 'Replaced rigid nowrap footer table with responsive div layout');
  assert.equal(/\bNike\b/i.test(copy.htmlBody), false, 'scrubCustomJerseyClaims removes Nike');
  assert.equal(/\u2014|\u2013/.test(copy.htmlBody), false, 'Zero em/en dashes in eBay HTML');

  const xssAttempt = wrapEbayFullTemplate('<script>alert(1)</script><p onclick="evil()">Test \u2014 Item</p>');
  assert.equal(xssAttempt.includes('<script>'), false);
  assert.equal(xssAttempt.includes('onclick='), false);
  assert.equal(/\u2014|\u2013/.test(xssAttempt), false);

  const innerCheck = generateEbayListingHtml({
    ...MEMORABILIA_ITEM,
    conditionDetails: 'Authentic Official Nike jersey \u2014 flawless'
  });
  assert.equal(/\bNike\b/i.test(innerCheck), false);
  assert.equal(/\bOfficial\b/i.test(innerCheck), false);
  assert.equal(/\u2014|\u2013/.test(innerCheck), false);
  assert.equal(scrubCustomJerseyClaims('Official Nike Jersey'), 'custom stitched jersey');
});

test('Phase 2: Facebook fee-adjusted pricing helper guards zero/missing landed_cost (Guardrail #2)', () => {
  // 1. Valid cost basis: positive buyer savings and positive seller extra net
  const priced = computeFacebookLocalPricing(MEMORABILIA_ITEM);
  assert.equal(priced.hasCostBasis, true);
  assert.equal(priced.needsCostBasisPrompt, false);
  assert.ok(priced.suggestedLocalPrice > 0 && priced.suggestedLocalPrice <= priced.ebayListPrice);
  assert.ok(priced.buyerSavings >= 0);
  assert.ok(priced.extraSellerProfit > 0, `Expected local cash to net more than eBay net (${priced.extraSellerProfit})`);

  // 2. Missing or zero landed_cost: no NaN, no negative savings, clean eBay List - 10% fallback + prompt
  for (const missingCostItem of [
    { item_name: 'Test Item', current_list_price: 100 },
    { item_name: 'Test Item', true_total_cost: 0, unit_price: 0, current_list_price: 100 },
    { item_name: 'Test Item', true_total_cost: null, current_list_price: 80 }
  ]) {
    const res = computeFacebookLocalPricing(missingCostItem);
    assert.equal(res.hasCostBasis, false);
    assert.equal(res.needsCostBasisPrompt, true);
    assert.ok(res.costBasisNotice.length > 0);
    assert.equal(res.suggestedLocalPrice, Math.round(res.ebayListPrice * 0.90));
    assert.ok(res.buyerSavings >= 0 && Number.isFinite(res.buyerSavings));
    assert.ok(Number.isFinite(res.suggestedLocalPrice));
    assert.ok(Number.isFinite(res.extraSellerProfit));
  }
});

test('Phase 2: Upgraded Facebook copy builds above-the-fold hook, delivery mode framing, tags, and zero HTML/em-dashes', () => {
  const fbLocal = generateFacebookCopy(MEMORABILIA_ITEM, {
    enforcePlatformRules: true,
    deliveryMode: 'local_pickup',
    pickupLocation: 'Decatur Police Precinct Safe Exchange Lot'
  });

  const firstLine = fbLocal.textBody.split('\n')[0];
  assert.ok(firstLine.includes('Brock Bowers'), 'Above-the-fold hook names subject immediately');
  assert.equal(/^Condition:/i.test(firstLine), false, 'Line 1 does not waste fold on generic Condition label');
  assert.ok(fbLocal.textBody.includes('Decatur Police Precinct Safe Exchange Lot'), 'Uses custom pickup location');
  assert.ok(fbLocal.textBody.includes('Local Pickup Only'), 'Reflects local_pickup deliveryMode');
  assert.equal(/<[a-z][\s\S]*>/i.test(fbLocal.textBody), false, 'Zero HTML tags in Facebook plain text');
  assert.equal(/\u2014|\u2013/.test(fbLocal.textBody), false, 'Zero em/en dashes in Facebook copy');
  assert.ok(Array.isArray(fbLocal.tags) && fbLocal.tags.length >= 12);

  const fbShip = generateFacebookCopy(MEMORABILIA_ITEM, {
    enforcePlatformRules: true,
    deliveryMode: 'shipping'
  });
  assert.ok(fbShip.textBody.includes('Tracked Shipping:'), 'Reflects shipping deliveryMode');
});

test('Phase 2: Dynamic listingFormConfig hides Vehicle Compatibility & Wearable Size for Mini Helmet, shows per itemType', () => {
  const miniHelmetCfg = resolveListingFormConfig({
    category: 'Mini Helmet',
    title: 'Signed Chicago Bears Mini Helmet HOF Hampton and Singletary',
    athlete: 'Mike Singletary & Dan Hampton',
    authenticator: 'JSA'
  });
  assert.equal(miniHelmetCfg.resolvedType, ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT);
  assert.equal(miniHelmetCfg.showVehicleCompatibility, false, 'Mini Helmet must not show Vehicle Compatibility');
  assert.equal(miniHelmetCfg.showSizeField, false, 'Mini Helmet must not show Wearable Size');
  assert.equal(miniHelmetCfg.showWearableControls, false, 'Mini Helmet must not show Wearable Apparel checkbox');
  assert.equal(miniHelmetCfg.showCustomJerseyCheckbox, false, 'Mini Helmet must not show Custom Jersey checkbox');
  assert.equal(miniHelmetCfg.showPickguardGuitarCheckbox, false, 'Mini Helmet must not show Pickguard Guitar checkbox');
  assert.equal(miniHelmetCfg.showMemorabiliaSection, true);
  assert.equal(miniHelmetCfg.showAmazonLookup, false);
  assert.equal(/KEMIMOTO|Kawasaki/i.test(JSON.stringify(miniHelmetCfg.placeholders)), false);

  const jerseyCfg = resolveListingFormConfig({
    category: 'Jersey',
    title: 'Brock Bowers Signed Custom Jersey'
  });
  assert.equal(jerseyCfg.resolvedType, ITEM_TYPES.AUTOGRAPHED_APPAREL);
  assert.equal(jerseyCfg.showSizeField, true);
  assert.equal(jerseyCfg.showWearableControls, true);
  assert.equal(jerseyCfg.showCustomJerseyCheckbox, true);
  assert.equal(jerseyCfg.showVehicleCompatibility, false);

  const guitarCfg = resolveListingFormConfig({
    category: 'Pickguard',
    title: 'Taylor Swift Signed Pickguard Display Acoustic Guitar'
  });
  assert.equal(guitarCfg.resolvedType, ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT);
  assert.equal(guitarCfg.showPickguardGuitarCheckbox, true);
  assert.equal(guitarCfg.showSizeField, false);
  assert.equal(guitarCfg.showVehicleCompatibility, false);

  const autoCfg = resolveListingFormConfig({
    category: 'Automotive',
    title: 'KEMIMOTO UTV Flip Windshield'
  });
  assert.equal(autoCfg.resolvedType, ITEM_TYPES.RETAIL_AUTOMOTIVE);
  assert.equal(autoCfg.showVehicleCompatibility, true);
  assert.equal(autoCfg.showMemorabiliaSection, false);
  assert.equal(autoCfg.showAmazonLookup, true);

  const elecCfg = resolveListingFormConfig({
    category: 'Electronics',
    title: 'Sony WH-1000XM5 Wireless Headphones'
  });
  assert.equal(elecCfg.resolvedType, ITEM_TYPES.RETAIL_ELECTRONICS);
  assert.equal(elecCfg.showVehicleCompatibility, false);
  assert.equal(elecCfg.showSizeField, false);
  assert.equal(elecCfg.showMemorabiliaSection, false);
  assert.equal(elecCfg.showAmazonLookup, true);

  const retailApparelCfg = resolveListingFormConfig({
    category: 'Shoes & Sneakers',
    title: 'Nike Air Max 90 Size 10.5'
  });
  assert.equal(retailApparelCfg.resolvedType, ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR);
  assert.equal(retailApparelCfg.showSizeField, true);
  assert.equal(retailApparelCfg.showMemorabiliaSection, false);
  assert.equal(retailApparelCfg.showCustomJerseyCheckbox, false);
});

// --- Merged from phase4-cross-channel-sync.test.js ---
import { describe as p4Describe, it as p4It, beforeEach as p4BeforeEach } from 'node:test';
import { DatabaseSync as P4DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestGet as platGet, onRequestPost as platPost, onRequestDelete as platDelete } from '../functions/api/items/[id]/platform-listings.js';
import { CLIENT_SETTABLE_ATTR_KEYS as P4_CLIENT_SETTABLE_ATTR_KEYS } from '../functions/api/items/[id].js';
import { createToken as p4CreateToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new P4DatabaseSync(':memory:');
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

p4Describe('Phase 4: Cross-Channel Listing Sync, Per-Channel Drafts & UI Safety', () => {
  let db;
  let cookie;
  const userId = 'usr-phase4-sync';
  const itemId = 'item-phase4-123456';

  p4BeforeEach(async () => {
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

    const token = await p4CreateToken({ userId, email: 'phase4@techtrek.test', tv: 1 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  p4It('persists manual cross-channel Draft and Listed statuses without requiring external_listing_id', async () => {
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

  p4It('allowlists channel_meta and Phase 3-4 attributes cleanly', () => {
    assert.ok(P4_CLIENT_SETTABLE_ATTR_KEYS.includes('channel_meta'));
    assert.ok(P4_CLIENT_SETTABLE_ATTR_KEYS.includes('category_id'));
    assert.ok(P4_CLIENT_SETTABLE_ATTR_KEYS.includes('shipping_policy'));
    assert.ok(P4_CLIENT_SETTABLE_ATTR_KEYS.includes('return_policy'));
  });
});
