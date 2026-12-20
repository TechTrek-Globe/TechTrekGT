import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ROUTES } from '../src/worker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');

const FORBIDDEN_TRADING_TOKENS = [
  'ws/api.dll',
  'X-EBAY-API',
  'RequesterCredentials',
  'eBayAuthToken',
  'GetMyeBaySelling',
  'GetItemRequest',
  'ReviseFixedPriceItem',
  'ReviseItem',
  'AddFixedPriceItem',
  'GeteBayDetails',
  'GetSuggestedCategories',
  'extractXmlTag',
  'xmlEscape',
  'normalizeTradingTitle',
  'buildEbayItemSpecificsXml',
  'extractTradingApiError',
  'discoverTradingFlatShippingService',
  'updateEbayListingSkuViaTrading',
  'updateEbayListingPriceViaTrading',
  'reviseEbayListingViaTrading',
  'createEbayListingViaTrading',
  'mergeLegacyTradingActiveListings',
  'isEbayTradingReadFallbackEnabled',
  'EBAY_TRADING_READ_FALLBACK',
  'trading_xml',
  'stampLegacyEbayListingSku',
  'backfillLegacyListingSku'
];

function collectSourceFiles(dir, exts) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (exts.some(ext => entry.name.endsWith(ext))) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

describe('Phase 2D zero-Trading regression guard', () => {
  test('outpost/functions and outpost/src contain zero Trading API XML identifiers', () => {
    const files = [
      ...collectSourceFiles(path.join(outpostRoot, 'functions'), ['.js']),
      ...collectSourceFiles(path.join(outpostRoot, 'src'), ['.js', '.jsx'])
    ];
    assert.ok(files.length > 50, `expected to scan the outpost source tree, found ${files.length} files`);

    const offenders = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of FORBIDDEN_TRADING_TOKENS) {
        if (text.includes(token)) {
          offenders.push(`${path.relative(outpostRoot, file)}: ${token}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `Trading API XML remnants found:\n${offenders.join('\n')}`);
  });

  test('wrangler.jsonc no longer declares the EBAY_TRADING_READ_FALLBACK var', () => {
    const wrangler = JSON.parse(fs.readFileSync(path.join(outpostRoot, 'wrangler.jsonc'), 'utf8'));
    const vars = wrangler.vars || {};
    assert.equal(Object.prototype.hasOwnProperty.call(vars, 'EBAY_TRADING_READ_FALLBACK'), false);
    assert.ok(vars.ADMIN_EMAIL, 'ADMIN_EMAIL var must stay intact');
  });

  test('tokenHelper only ever calls getOffers with the required sku query parameter', () => {
    const text = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/tokenHelper.js'), 'utf8');
    assert.ok(text.includes('export async function getInventoryOffersBySku'), 'getInventoryOffersBySku must remain exported');
    assert.ok(
      text.includes('/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}'),
      'getOffers must always be called with the sku query parameter'
    );
    assert.equal(/\/sell\/inventory\/v1\/offer\?listing_id/.test(text), false, 'getOffers must never pass listing_id');
    assert.equal(/\/sell\/inventory\/v1\/offer\?(?!sku=)/.test(text), false, 'getOffers must never use an unparameterized query');
  });

  test('POST /api/ebay/migrate-listings stays registered in the route table', () => {
    const route = ROUTES.find(r => r.method === 'POST' && r.pattern === '/api/ebay/migrate-listings');
    assert.ok(route, 'The REST-only migrate-listings endpoint must remain registered');
    assert.equal(route.auth, 'session');
  });

  test('migrate-listings reports 25002 with seller guidance and never calls the Trading SKU backfill', () => {
    const text = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/migrate-listings.js'), 'utf8');
    assert.ok(text.includes('Custom Label SKU in eBay Seller Hub'));
    assert.ok(text.includes('Migrated (verified via post-timeout offer lookup)'));
    assert.ok(text.includes('missing_ebay_sku'));
    assert.equal(text.includes('updateEbayListingSkuViaTrading'), false);
  });
});
