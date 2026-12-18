import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeExtractedItemPayload,
  isAllowedPristineUrl,
  deriveCertVerificationUrl
} from '../functions/utils/extractionNormalizer.js';
import { mergeExtractionSources } from '../src/utils/extractionMerge.js';
import { parsePristineAuctionUrl, parsePristineAuctionHtmlOrText } from '../src/utils/pristineParser.js';
import { ITEM_TYPES, getSmartListingWindow } from '../functions/utils/itemTypeSchema.js';

describe('Checkpoint B: Extraction Normalizer & Enum Snapping', () => {
  test('snaps Vision raw values to canonical Outpost enums and reconciles item_color to color', () => {
    const out = normalizeExtractedItemPayload({
      title: 'Ken Griffey Jr Signed Mariners Custom Stitched Jersey',
      category: 'Autographed Jersey',
      item_color: 'royal blue',
      ink_color: 'silver paint pen',
      signature_location: 'back number',
      authenticator: 'PSA/DNA',
      auth_type: 'In The Presence',
      cert_number: '#AB12345',
      jersey_style: 'Custom',
      condition: 'Brand New / Excellent'
    });

    assert.equal(out.category, 'Jersey');
    assert.equal(out.item_type, ITEM_TYPES.AUTOGRAPHED_APPAREL);
    assert.equal(out.color, 'Royal Blue');
    assert.equal(out.ink_color, 'Silver Paint Pen');
    assert.equal(out.signature_location, 'Number');
    assert.equal(out.authenticator, 'PSA');
    assert.equal(out.auth_type, 'Witnessed');
    assert.equal(out.cert_number, 'AB12345');
    assert.equal(out.cert_verification_url, 'https://www.psacard.com/cert/AB12345');
    assert.equal(out.jersey_style, 'Custom Stitched');
    assert.equal(out.is_custom_jersey, true);
    assert.equal(out.is_wearable, true);
    assert.equal(out.item_condition, 'Like New');
  });

  test('preserves signed metadata on non-memorabilia profile when autograph signal detected', () => {
    const out = normalizeExtractedItemPayload({
      title: 'Signed Nike Golf Hat',
      category: 'Hat / Cap',
      item_type: ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR,
      is_signed_detected: true,
      athlete: 'Tiger Woods',
      authenticator: 'Upper Deck',
      cert_number: 'UDA99887'
    });

    assert.equal(out.is_signed_detected, true);
    assert.equal(out.athlete_person, 'Tiger Woods');
    assert.equal(out.authenticator, 'Upper Deck');
    assert.equal(out.cert_number, 'UDA99887');
    assert.ok(out.cert_verification_url.includes('upperdeck.com'));
  });

  test('enforces strict Pristine host allowlist and rejects SSRF / non-Pristine hosts', () => {
    assert.equal(isAllowedPristineUrl('https://www.pristineauction.com/a13638692-Test-Lot'), true);
    assert.equal(isAllowedPristineUrl('https://pristineauction.com/a13638692-Test-Lot'), true);
    assert.equal(isAllowedPristineUrl('https://evil.com/pristineauction.com/a13638692'), false);
    assert.equal(isAllowedPristineUrl('http://127.0.0.1:8787/a13638692'), false);
    assert.equal(isAllowedPristineUrl('javascript:alert(1)'), false);

    const bad = parsePristineAuctionUrl('https://169.254.169.254/latest/meta-data');
    assert.equal(bad.ok, false);
  });

  test('derives official verification URLs for major authenticators', () => {
    assert.equal(deriveCertVerificationUrl('JSA', 'WA123456'), 'https://www.spenceloa.com/verify-authenticity/results?certificateNumber=WA123456');
    assert.equal(deriveCertVerificationUrl('Beckett', 'BH55443'), 'https://www.beckett-authentication.com/get-data/BH55443');
    assert.equal(deriveCertVerificationUrl('CGC', '4412345001'), 'https://www.cgccomics.com/certlookup/4412345001');
  });
});

describe('Checkpoint B: Pristine Parser & Combined Vision Merge', () => {
  test('pristineParser emits canonical auth_type, cert_verification_url, and visual fields', () => {
    const res = parsePristineAuctionHtmlOrText(
      'Ken Griffey Jr. Signed Black Custom Jersey Inscribed "HOF 16" (JSA Witnessed) Cert # WA889911. Signed in silver paint pen on back number.',
      'https://www.pristineauction.com/a13638692-Ken-Griffey-Jr-Signed-Black-Custom-Jersey-JSA'
    );
    assert.equal(res.ok, true);
    assert.equal(res.extracted.source_lot_ref, '13638692');
    assert.equal(res.extracted.authenticator, 'JSA');
    assert.equal(res.extracted.auth_type, 'Witnessed');
    assert.equal(res.extracted.cert_number, 'WA889911');
    assert.ok(res.extracted.cert_verification_url.includes('WA889911'));
    assert.equal(res.extracted.ink_color, 'Silver Paint Pen');
    assert.equal(res.extracted.color, 'Black');
    assert.equal(res.extracted.jersey_style, 'Custom Stitched');
  });

  test('mergeExtractionSources combines Pristine metadata with Vision visual findings without clobbering', () => {
    const pristine = {
      title: 'Mike Singletary Signed Bears Speed Mini Helmet (JSA)',
      category: 'Mini Helmet',
      athlete: 'Mike Singletary',
      team_or_band: 'Chicago Bears',
      authenticator: 'JSA',
      auth_type: 'Witnessed',
      cert_number: 'WP445566',
      source_vendor: 'Pristine Auction',
      source_lot_ref: '13638692',
      image_urls: ['https://cdn.pristineauction.com/lot1.jpg'],
      specs: { 'Pristine Lot #': '13638692' },
      features: ['Hand-signed by Mike Singletary']
    };
    const vision = {
      title: 'Signed Bears Mini Helmet',
      category: 'Mini Helmet',
      authenticator: 'Beckett', // lower priority than Pristine cert metadata
      ink_color: 'Gold Paint Pen',
      signature_location: 'Side Panel',
      color: 'Navy',
      brand: 'Riddell',
      equipment_model: 'Riddell Speed Mini Helmet',
      framing_status: 'UV Acrylic Case',
      image_urls: ['https://example.com/photo2.jpg'],
      specs: { Brand: 'Riddell' },
      features: ['Signed in Gold Paint Pen']
    };

    const { merged, fieldSources } = mergeExtractionSources(pristine, vision);
    assert.equal(merged.source_lot_ref, '13638692');
    assert.equal(merged.authenticator, 'JSA');
    assert.equal(merged.cert_number, 'WP445566');
    assert.equal(fieldSources.cert_number, 'pristine');

    assert.equal(merged.ink_color, 'Gold Paint Pen');
    assert.equal(merged.signature_location, 'Side Panel');
    assert.equal(merged.color, 'Navy');
    assert.equal(merged.brand, 'Riddell');
    assert.equal(merged.framing_status, 'UV Acrylic Case');
    assert.equal(fieldSources.ink_color, 'vision');

    assert.equal(merged.specs['Pristine Lot #'], '13638692');
    assert.equal(merged.specs.Brand, 'Riddell');
    assert.equal(merged.features.length, 2);
    assert.equal(merged.image_urls[0], 'https://cdn.pristineauction.com/lot1.jpg');
    assert.equal(merged.image_urls.length, 2);
  });

  test('pristineParser and normalizer extract ink, shell color, signature location, multiple inscriptions, and best_listing_window', () => {
    const res = parsePristineAuctionHtmlOrText(
      'Mike Singletary & Dan Hampton Signed Navy Chicago Bears Speed Mini Helmet. Hand-signed on the side in silver paint pen with "HOF 98" and "HOF 02" inscriptions. JSA #WP778899.',
      'https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA'
    );
    assert.equal(res.ok, true);
    assert.equal(res.extracted.color, 'Navy');
    assert.equal(res.extracted.ink_color, 'Silver Paint Pen');
    assert.equal(res.extracted.signature_location, 'Side Panel');
    assert.equal(res.extracted.inscription, 'HOF 98 / HOF 02');
    assert.ok(res.extracted.best_listing_window.includes('NFL'));

    // Also test lifting visual fields from specs map + seasonality across domains
    const lifted = normalizeExtractedItemPayload({
      title: 'Signed Taylor Swift Acoustic Guitar',
      category: 'Guitar',
      specs: { Color: 'Sunburst', 'Ink Color': 'Black', 'Signed Location': 'Pickguard' }
    });
    assert.equal(lifted.color, 'Sunburst');
    assert.equal(lifted.ink_color, 'Black Sharpie');
    assert.equal(lifted.signature_location, 'Pickguard');
    assert.ok(lifted.best_listing_window.includes('Tour Dates'));
    assert.ok(getSmartListingWindow(ITEM_TYPES.RETAIL_LAWN_GARDEN, 'Lawn & Garden').includes('Spring'));

    // Also test Pristine clipboard HTML image extraction (srcset, _next/image, protocol-relative)
    const htmlParsed = parsePristineAuctionHtmlOrText(`
      <div>
        <h1>Mike Singletary &amp; Dan Hampton Signed Bears Speed Mini Helmet</h1>
        <img src="/assets/logo.svg" alt="Pristine logo" />
        <img srcset="https://d1w8cc2yygc27j.cloudfront.net/thumb.jpg 300w, https://d1w8cc2yygc27j.cloudfront.net/full-lot-1.jpg 1200w" />
        <img src="/_next/image?url=https%3A%2F%2Fd1w8cc2yygc27j.cloudfront.net%2Ffull-lot-2.jpg&w=1080&q=75" />
      </div>
    `, 'https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA');
    assert.equal(htmlParsed.ok, true);
    assert.deepEqual(htmlParsed.extracted.image_urls, [
      'https://d1w8cc2yygc27j.cloudfront.net/full-lot-2.jpg',
      'https://d1w8cc2yygc27j.cloudfront.net/full-lot-1.jpg'
    ]);
    assert.equal(htmlParsed.extracted.image_url, 'https://d1w8cc2yygc27j.cloudfront.net/full-lot-2.jpg');
  });
});
