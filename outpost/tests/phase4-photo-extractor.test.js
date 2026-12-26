import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { onRequestPost as generateDetailsPost, extractItemDetailsFromPhotos } from '../functions/api/ai/generate-ebay-details.js';
import { CLIENT_SETTABLE_ATTR_KEYS } from '../functions/api/items/[id].js';
import { createToken } from '../functions/utils/auth.js';
import { ITEM_TYPES } from '../functions/utils/itemTypeSchema.js';
import { preparePhotoForVision, MAX_VISION_PHOTOS } from '../src/utils/imageResize.js';
import * as auctionApi from '../src/utils/auctionApi.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

describe('Photo Drop-In Multimodal Item Interpreter', () => {
  let cookie;
  let originalFetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    const token = await createToken({ userId: 'usr-photo-1', email: 'photo@techtrek.test', tv: 1 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('rejects unauthenticated requests and validates photo counts / MIME types / payloads', async () => {
    const env = { JWT_SECRET: SECRET, GEMINI_API_KEY: 'test-key-123' };

    const r401 = await generateDetailsPost({
      request: new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'extract_from_photos', images: [] })
      }),
      env
    });
    assert.equal(r401.status, 401);

    const rEmpty = await generateDetailsPost({
      request: new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ mode: 'extract_from_photos', images: [] })
      }),
      env
    });
    assert.equal(rEmpty.status, 400);

    const rBadMime = await generateDetailsPost({
      request: new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          mode: 'extract_from_photos',
          images: [{ mimeType: 'image/svg+xml', data: VALID_PNG_BASE64 }]
        })
      }),
      env
    });
    assert.equal(rBadMime.status, 400);

    const rTooMany = await generateDetailsPost({
      request: new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          mode: 'extract_from_photos',
          images: Array.from({ length: MAX_VISION_PHOTOS + 1 }, () => ({ mimeType: 'image/png', data: VALID_PNG_BASE64 }))
        })
      }),
      env
    });
    assert.equal(rTooMany.status, 400);
  });

  it('sends multimodal inlineData parts for 2 photos and enforces schema/guardrails on extracted output', async () => {
    let capturedBody = null;
    globalThis.fetch = async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                item_type: 'autographed_sports_equipment',
                title: 'Mike Singletary Signed Bears Mini Helmet — JSA',
                brand: 'Riddell',
                model: 'Speed Mini Helmet',
                product_type: 'Mini Helmet',
                condition: 'Like New',
                condition_header: 'AUTHENTIC HAND-SIGNED MINI HELMET',
                condition_subheader: 'Clean display crown — JSA sticker verified',
                athlete: 'Mike Singletary',
                team_or_band: 'Chicago Bears',
                sport_genre: 'NFL',
                authenticator: 'JSA',
                cert_number: 'WC827885',
                inscription: 'HOF 98',
                size: 'XL',
                is_wearable: true,
                is_custom_jersey: true,
                compatibility: 'Kawasaki Mule 4000',
                features: ['Hand-signed on crown', 'JSA hologram WC827885'],
                specs: { 'Equipment Model': 'Riddell Speed Mini', 'Ink Color': 'Silver Paint Pen' },
                included_in_sale: 'Signed mini helmet with JSA COA sticker',
                description: 'Hand-signed Mike Singletary mini helmet — authentic display piece.',
                confidence_notes: 'Read JSA sticker WC827885 clearly from photo 2.',
                photo_types: ['front', 'auth_sticker'],
                auth_photo_inspected: true
              })
            }]
          }
        }]
      }), { status: 200 });
    };

    const res = await generateDetailsPost({
      request: new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          mode: 'extract_from_photos',
          images: [
            { mimeType: 'image/jpeg', data: `data:image/jpeg;base64,${VALID_PNG_BASE64}` },
            { mimeType: 'image/png', data: VALID_PNG_BASE64 }
          ]
        })
      }),
      env: { JWT_SECRET: SECRET, GEMINI_API_KEY: 'test-key-vision' }
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.images_analyzed, 2);

    // Verify Gemini received 1 text part + 2 inlineData photo parts
    const userParts = capturedBody.contents[0].parts;
    assert.equal(userParts.length, 3);
    assert.equal(userParts[1].inlineData.mimeType, 'image/jpeg');
    assert.equal(userParts[2].inlineData.mimeType, 'image/png');
    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');

    // Verify guardrails stripped em dashes and blocked wearable/compatibility leakage onto Mini Helmet
    const ext = body.extracted;
    assert.equal(ext.item_type, ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT);
    assert.equal(ext.title.includes('\u2014'), false);
    assert.equal(ext.description.includes('\u2014'), false);
    assert.equal(ext.is_wearable, false);
    assert.equal(ext.size, '');
    assert.equal(ext.is_custom_jersey, false);
    assert.equal(ext.compatibility, '');
    assert.equal(ext.cert_number, 'WC827885');
    assert.equal(ext.authenticator, 'JSA');
    assert.equal(ext.specs['Equipment Model'], 'Riddell Speed Mini');
  });

  it('validates client resize helper constraints, auctionApi export, and Item Details integration', async () => {
    assert.equal(MAX_VISION_PHOTOS, 12);
    assert.equal(typeof auctionApi.interpretListingPhotosApi, 'function');
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('compatibility'));
    await assert.rejects(
      () => preparePhotoForVision({ name: 'notes.txt', type: 'text/plain' }),
      /Unsupported file/
    );

    const editTabCode = fs.readFileSync(path.join(__dirname, '../src/components/edit/EditTabDetails.jsx'), 'utf8');
    const editModalCode = fs.readFileSync(path.join(__dirname, '../src/components/EditItemModal.jsx'), 'utf8');
    assert.ok(editTabCode.includes('<PhotoDropExtractor'), 'EditTabDetails must mount PhotoDropExtractor');
    assert.ok(editModalCode.includes('onApplyFields='), 'EditItemModal must wire batch photo patch handler to EditTabDetails');
    assert.equal(editTabCode.includes('\u2014'), false);
    assert.equal(/\bwindow\.alert\b|\balert\(/.test(editTabCode), false);
  });
});
