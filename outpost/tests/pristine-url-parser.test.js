import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPristineAuctionUrl,
  formatPristineSlugTitle,
  parsePristineAuctionUrl,
  parsePristineAuctionHtmlOrText
} from '../src/utils/pristineParser.js';
import { ITEM_TYPES } from '../functions/utils/itemTypeSchema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Pristine Auction URL & Smart Paste Parser', () => {
  it('validates Pristine Auction URLs accurately', () => {
    assert.equal(
      isPristineAuctionUrl('https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA'),
      true
    );
    assert.equal(isPristineAuctionUrl('www.pristineauction.com/a1234567-Test-Item-JSA'), true);
    assert.equal(isPristineAuctionUrl('https://www.ebay.com/itm/1234567890'), false);
    assert.equal(isPristineAuctionUrl('not a url with spaces'), false);
    assert.equal(isPristineAuctionUrl(''), false);
  });

  it('extracts structured item fields from the dual-signed Bears Mini Helmet Pristine URL', () => {
    const res = parsePristineAuctionUrl(
      'https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA'
    );
    assert.equal(res.ok, true);
    assert.equal(res.lotRef, '13638692');

    const ex = res.extracted;
    assert.equal(ex.title, 'Mike Singletary Dan Hampton Signed Bears Speed Mini Helmet JSA');
    assert.equal(ex.source_vendor, 'Pristine Auction');
    assert.equal(ex.source_lot_ref, '13638692');
    assert.equal(ex.athlete, 'Mike Singletary & Dan Hampton');
    assert.equal(ex.team_or_band, 'Chicago Bears');
    assert.equal(ex.sport_genre, 'Football');
    assert.equal(ex.authenticator, 'JSA');
    assert.equal(ex.product_type, 'Mini Helmet');
    assert.equal(ex.brand, 'Riddell');
    assert.equal(ex.equipment_model, 'Riddell Speed Mini Helmet');
    assert.equal(ex.condition, 'Like New');
    assert.equal(ex.item_type, ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT);
    assert.equal(ex.is_wearable, false);
  });

  it('disambiguates shared mascots by memorabilia context', () => {
    const mlbRes = parsePristineAuctionUrl(
      'https://www.pristineauction.com/a9999001-Ozzie-Smith-Signed-Cardinals-Baseball-Bat-Beckett'
    );
    assert.equal(mlbRes.ok, true);
    assert.equal(mlbRes.extracted.team_or_band, 'St. Louis Cardinals');
    assert.equal(mlbRes.extracted.sport_genre, 'Baseball');
    assert.equal(mlbRes.extracted.authenticator, 'Beckett');

    const nflRes = parsePristineAuctionUrl(
      'https://www.pristineauction.com/a9999002-Larry-Fitzgerald-Signed-Cardinals-Speed-Helmet-PSA-DNA'
    );
    assert.equal(nflRes.ok, true);
    assert.equal(nflRes.extracted.team_or_band, 'Arizona Cardinals');
    assert.equal(nflRes.extracted.sport_genre, 'Football');
    assert.equal(nflRes.extracted.authenticator, 'PSA');
  });

  it('extracts cert numbers, images, and specs from pasted Pristine HTML and plain text', () => {
    const sampleHtml = `
      <html>
        <head>
          <meta property="og:title" content="Mike Singletary &amp; Dan Hampton Signed Bears Speed Mini Helmet (JSA) | Pristine Auction" />
          <meta property="og:image" content="https://cdn.pristineauction.com/lots/13638692-main.jpg" />
          <meta property="og:description" content="Dual hand-signed Riddell Speed Mini Helmet authenticated by JSA Witnessed." />
        </head>
        <body>
          <h1>Mike Singletary &amp; Dan Hampton Signed Bears Speed Mini Helmet (JSA)</h1>
          <img src="https://cdn.pristineauction.com/lots/13638692-alt.jpg" />
          <div>Auction ID: 13638692</div>
          <div>Authentication: JSA Witnessed</div>
          <div>Certificate Number: WC827885</div>
          <div>Signature Location: Crown</div>
          <div>Inscribed "HOF 98 / HOF 02"</div>
        </body>
      </html>
    `;

    const res = parsePristineAuctionHtmlOrText(
      sampleHtml,
      'https://www.pristineauction.com/a13638692-Mike-Singletary-Dan-Hampton-Signed-Bears-Speed-Mini-Helmet-JSA'
    );

    assert.equal(res.ok, true);
    assert.equal(res.lotRef, '13638692');
    assert.equal(res.extracted.cert_number, 'WC827885');
    assert.equal(res.extracted.authenticator, 'JSA');
    assert.equal(res.extracted.signature_location, 'Crown');
    assert.equal(res.extracted.inscription, 'HOF 98 / HOF 02');
    assert.equal(res.extracted.specs['Authentication Tier'], 'Witnessed');
    assert.equal(res.extracted.image_url, 'https://cdn.pristineauction.com/lots/13638692-main.jpg');
    assert.deepEqual(res.extracted.image_urls, [
      'https://cdn.pristineauction.com/lots/13638692-main.jpg',
      'https://cdn.pristineauction.com/lots/13638692-alt.jpg'
    ]);

    const plainTextRes = parsePristineAuctionHtmlOrText(
      'Mike Singletary & Dan Hampton Signed Bears Speed Mini Helmet\nLot #13638692\nAuthentication: JSA\nCertificate Number: WC827885'
    );
    assert.equal(plainTextRes.ok, true);
    assert.equal(plainTextRes.extracted.cert_number, 'WC827885');
    assert.equal(plainTextRes.extracted.source_lot_ref, '13638692');
  });

  it('flags Cloudflare challenge HTML cleanly instead of importing placeholder text', () => {
    const challengeRes = parsePristineAuctionHtmlOrText(
      '<title>Just a moment...</title><script>window._cf_chl_opt = { cType: "managed" };</script>Enable JavaScript and cookies to continue'
    );
    assert.equal(challengeRes.ok, false);
    assert.equal(challengeRes.isChallengePage, true);
  });

  it('wires Pristine link and photo extraction into EditTabDetails without em dashes, alerts, or DOMParser', () => {
    const parserSrc = fs.readFileSync(path.resolve(__dirname, '../src/utils/pristineParser.js'), 'utf8');
    const extractorSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/listing/PhotoDropExtractor.jsx'), 'utf8');
    const editTabSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/edit/EditTabDetails.jsx'), 'utf8');
    const acqSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/edit/AcquisitionCostCard.jsx'), 'utf8');

    assert.equal(parserSrc.includes('\u2014'), false);
    assert.equal(extractorSrc.includes('\u2014'), false);
    assert.equal(acqSrc.includes('\u2014'), false);
    assert.equal(/\bnew\s+DOMParser\b/.test(parserSrc), false);
    assert.equal(extractorSrc.includes('window.alert'), false);
    assert.match(extractorSrc, /Import from Pristine Auction Link or Page Text/);
    assert.match(extractorSrc, /Smart Paste Page/);
    assert.match(editTabSrc, /<PhotoDropExtractor/);
    assert.match(acqSrc, /source_vendor/);
    assert.match(acqSrc, /source_lot_ref/);
    assert.equal(formatPristineSlugTitle('Test-JSA-HOF-Card-8x10').includes('JSA'), true);
  });
});
