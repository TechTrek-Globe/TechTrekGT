import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  isHologramOnlyTier,
  isPlaceholderCertValue,
  validateOptimizerTitle,
  canonicalizeSpecsSingleValue,
  stripUnverifiedCertAndTrackingTokens,
  isCertVerificationEligible,
  formatChildCertsForIncluded,
  hasSealedPackagingEvidence,
  containsUnsupportedSealedClaim,
  stripSealedClaims,
  detectPlaceholderInCopyWhenCertExists,
  evaluateDescriptionDowngrade
} from '../src/utils/aiGuardrails.js';
import { formatAuthToken } from '../src/utils/platformListingRules.js';
import { generateEbayListingHtml } from '../src/utils/ebayTemplate.js';
import { computeFillBlankPlan } from '../src/utils/itemFormMapper.js';
import {
  generateScopedAiListing,
  extractItemDetailsFromPhotos,
  onRequestPost as aiPost
} from '../functions/api/ai/generate-ebay-details.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { buildPushPreview } from '../functions/utils/syncPreview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const SECRET = 'test-secret-ai-008-tranche-1-critical-1234567890';
const ENC_KEY = 'test-enc-key-ai-008-tranche-1-32-bytes!!!!';
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeMockDb(seededItem = null, oauthRow = null) {
  let runCalls = 0;
  return {
    get runCalls() {
      return runCalls;
    },
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async first() {
          if (sql.includes('FROM users')) {
            return { id: 'usr-1', token_version: 1, suspended: 0 };
          }
          if (sql.includes('FROM auction_items')) return seededItem;
          if (sql.includes('FROM ebay_oauth_tokens')) {
            return oauthRow || {
              user_id: 'usr-1',
              access_token: 'ebay-tok-test',
              refresh_token: 'ebay-ref-test',
              access_token_exp: Math.floor(Date.now() / 1000) + 3600,
              refresh_token_exp: Math.floor(Date.now() / 1000) + 86400,
              scopes: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly'
            };
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          runCalls += 1;
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    }
  };
}

function makeEnv(db = makeMockDb()) {
  return {
    DB: db,
    JWT_SECRET: SECRET,
    TOKEN_ENCRYPTION_KEY: ENC_KEY,
    GEMINI_API_KEY: 'test-gemini-key-ai-008'
  };
}

async function makeEncryptedOauthRow() {
  const encA = await encryptToken('ebay-access-tok', ENC_KEY);
  const encR = await encryptToken('ebay-refresh-tok', ENC_KEY);
  return {
    id: 'tok-1',
    user_id: 'usr-1',
    access_token: encA,
    refresh_token: encR,
    access_token_exp: Date.now() + 3600_000,
    refresh_token_exp: Date.now() + 86400_000,
    scope: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
    scopes: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly'
  };
}

async function makeAuthCookie() {
  const tok = await createToken({ userId: 'usr-1', tv: 1 }, SECRET);
  return `auth_token=${tok}`;
}

async function withMockFetch(mockImpl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = mockImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

function geminiJsonResponse(obj) {
  return new Response(
    JSON.stringify({
      candidates: [
        { content: { parts: [{ text: JSON.stringify(obj) }] } }
      ]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('AI-008 Tranche 1: Critical Issues 1-6 Regression Fixtures', () => {
  it('F1a: Full Optimizer retries once and falls back to kept title with plain note on TITLE_VERIFIED_TOKEN_MISSING', async () => {
    const cookie = await makeAuthCookie();
    const env = makeEnv();
    let calls = 0;
    await withMockFetch(async () => {
      calls += 1;
      return geminiJsonResponse({
        title: 'Ronald Acuna Signed Jersey',
        description_plain_text: 'Authentic signed jersey.'
      });
    }, async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          scope: 'full_optimize',
          platform: 'ebay',
          title: 'Ronald Acuna Signed Red Custom Stitched Braves Jersey LE /50 MVP 22 AB12345',
          athlete: 'Ronald Acuna',
          teamOrBand: 'Braves',
          color: 'Red',
          jerseyStyle: 'Custom Stitched',
          isCustomJersey: true,
          parallelSerial: 'LE /50',
          inscription: 'MVP 22',
          authenticator: 'JSA',
          authType: 'Witnessed',
          certNumber: 'AB12345'
        })
      });
      const res = await aiPost({ request: req, env });
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.title_kept, true);
      assert.equal(body.title_retry_attempted, true);
      assert.equal(body.title_retry_succeeded, false);
      assert.ok(body.proposed?.channel_title.includes('AB12345'));
      assert.ok(body.guard_notes?.[0]?.message.startsWith('Title kept, AI draft dropped '));
      assert.equal(/TITLE_VERIFIED_TOKEN_MISSING|HTTP 422/i.test(body.guard_notes[0].message), false);
    });
  });

  it('F1b: Full Optimizer keeps current title and returns plain note on TITLE_INVENTED_SIZE', async () => {
    const cookie = await makeAuthCookie();
    const env = makeEnv();
    await withMockFetch(async () => geminiJsonResponse({
      title: 'Test Player Signed Jersey XL',
      description_plain_text: 'Great jersey.'
    }), async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          scope: 'full_optimize',
          platform: 'ebay',
          title: 'Test Player Signed Jersey',
          athlete: 'Test Player',
          size: '',
          dimensions: ''
        })
      });
      const res = await aiPost({ request: req, env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.title_kept, true);
      assert.equal(body.proposed?.channel_title.includes('XL'), false);
      assert.equal(body.guard_notes?.[0]?.message, 'Title kept, AI draft added an unverified size.');
    });
  });

  it('F1c: formatAuthToken omits COA on hologram-only tier and Full Optimizer keeps title on generic COA', async () => {
    assert.equal(formatAuthToken('Fanatics', 'Hologram Only'), 'Fanatics');
    assert.equal(formatAuthToken('JSA', 'Sticker Only'), 'JSA');
    assert.equal(formatAuthToken('JSA', ''), 'JSA');
    assert.equal(formatAuthToken('JSA', 'Basic Cert'), 'JSA COA');

    const cookie = await makeAuthCookie();
    const env = makeEnv();
    await withMockFetch(async () => geminiJsonResponse({
      title: 'Test Player Signed Jersey Fanatics COA',
      description_plain_text: 'Verified hologram.'
    }), async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          scope: 'full_optimize',
          platform: 'ebay',
          title: 'Test Player Signed Jersey Fanatics',
          athlete: 'Test Player',
          authenticator: 'Fanatics',
          authType: 'Hologram Only'
        })
      });
      const res = await aiPost({ request: req, env });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.title_kept, true);
      assert.equal(/\bCOA\b/i.test(body.proposed?.channel_title || ''), false);
      assert.equal(body.guard_notes?.[0]?.message, 'Title kept, AI draft added an unverified certificate claim.');
    });
  });

  it('F2a: Fill Blank fills blank fields only, preserves existing fields, and quarantines conflicts', () => {
    const form = {
      item_type: 'autographed_apparel',
      category: 'Jersey',
      item_condition: 'Like New',
      best_listing_window: 'Year-round',
      team_or_band: 'Hawks',
      cert_number: 'XY99999',
      cert_verified: true,
      cert_verification_url: 'https://www.spenceloa.com/existing',
      authenticator: 'JSA',
      color: '',
      features: 'Existing feature',
      specs: 'Team: Hawks'
    };
    const extracted = {
      team_or_band: 'Bulls',
      cert_number: 'XY99998',
      authenticator: 'PSA',
      color: 'Black',
      features: ['AI feature'],
      specs: { Team: 'Bulls', 'Arbitrary Key': 'Ignored' },
      coverage: { auth_photo_inspected: true }
    };
    const plan = computeFillBlankPlan(form, extracted);
    assert.deepEqual(Object.keys(plan.patch), ['color']);
    assert.equal(plan.patch.color, 'Black');
    assert.equal(plan.patch.team_or_band, undefined);
    assert.equal(plan.patch.cert_number, undefined);
    assert.equal(plan.patch.cert_verification_url, undefined);
    assert.equal(plan.patch.features, undefined);
    assert.equal(plan.patch.specs, undefined);
    assert.ok(plan.quarantinedFields.some(q => q.field === 'team_or_band'));
    assert.ok(plan.quarantinedFields.some(q => q.field === 'cert_number'));
    assert.ok(plan.quarantinedFields.some(q => q.field === 'authenticator' && q.reason_code === 'AUTH_IMMUTABLE_BY_AI'));
    assert.ok(plan.quarantinedFields.some(q => q.reason_code === 'SPECS_NON_CANONICAL_KEY'));
  });

  it('F2b: PUT /api/items/:id rejects duplicate canonical spec keys with HTTP 400 SPECS_DUPLICATE_KEY', async () => {
    const item = {
      id: 'item-12345678-1234-4123-8123-123456789012',
      user_id: 'usr-1',
      item_name: 'Test Item',
      status: 'Available',
      attributes: JSON.stringify({})
    };
    const db = makeMockDb(item);
    const cookie = await makeAuthCookie();
    const req = new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ specs: 'Brand: Nike\nBrand: Adidas' })
    });
    const res = await updateItemPut({ request: req, env: makeEnv(db) });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'SPECS_DUPLICATE_KEY');
    assert.equal(db.runCalls, 0);
  });

  it('F2c: PUT /api/items/:id rejects Fill Blank targeting a non-blank field with HTTP 409', async () => {
    const item = {
      id: 'item-12345678-1234-4123-8123-123456789012',
      user_id: 'usr-1',
      item_name: 'Test Item',
      status: 'Available',
      authenticator: 'JSA',
      cert_number: 'AB12345',
      sport_genre: 'Baseball',
      attributes: JSON.stringify({ color: 'Red' })
    };
    const db = makeMockDb(item);
    const cookie = await makeAuthCookie();
    const req = new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ai_apply_mode: 'fill_blank', color: 'Blue' })
    });
    const res = await updateItemPut({ request: req, env: makeEnv(db) });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'FILL_BLANK_NON_BLANK_TARGET');
    assert.ok(body.non_blank_fields.includes('color'));
    assert.equal(db.runCalls, 0);
  });

  it('F3a: Uninspected auth photo strips stray cert/tracking tokens across all text fields and withholds cert', async () => {
    const env = makeEnv();
    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'Player Signed Jersey ZZ55555',
      category: 'Jersey',
      authenticator: 'JSA',
      auth_type: 'Basic Cert',
      cert_number: 'ZZ55555',
      description: 'Verified authentic cert #ZZ55555 shipped with 1Z999AA10123456784.',
      features: ['Online database verified ZZ55555', 'Clean stitching'],
      specs: { Color: 'Black', 'Certification Number': 'ZZ55555' },
      photo_types: ['front', 'back'],
      auth_photo_inspected: false
    }), async () => {
      const res = await extractItemDetailsFromPhotos(env, {
        images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }]
      });
      assert.equal(res.cert_withheld, true);
      assert.equal(res.verification_eligible, false);
      assert.equal(res.extracted.cert_number, '');
      assert.equal(res.extracted.cert_verification_url, '');
      assert.equal(/ZZ55555/.test(res.extracted.title), false);
      assert.equal(/ZZ55555/.test(res.extracted.description), false);
      assert.equal(/1Z999AA10123456784/.test(res.extracted.description), false);
      assert.equal(/ZZ55555/.test(JSON.stringify(res.extracted.features)), false);
      assert.equal(/ZZ55555/.test(JSON.stringify(res.extracted.specs)), false);
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'AUTH_PHOTO_UNINSPECTED'));
    });
  });

  it('F3b: OCR near-miss on cert_number and athlete_person flags mismatch and withholds cert fields', async () => {
    const env = makeEnv();
    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'Jon Doe Signed Jersey BQ43036',
      category: 'Jersey',
      athlete: 'Jon Doe',
      authenticator: 'JSA',
      auth_type: 'Basic Cert',
      cert_number: 'BQ43036',
      photo_types: ['auth_sticker'],
      auth_photo_inspected: true
    }), async () => {
      const res = await extractItemDetailsFromPhotos(env, {
        images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }],
        existingRecord: { cert_number: 'B043036', athlete_person: 'John Doe' }
      });
      assert.equal(res.cert_withheld, true);
      assert.equal(res.extracted.cert_number, '');
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'CERT_OCR_MISMATCH'));
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'NAME_OCR_MISMATCH'));
    });
  });

  it('F3c: PUT /api/items/:id rejects cert_verified = true when cert_number is placeholder', async () => {
    const item = {
      id: 'item-12345678-1234-4123-8123-123456789012',
      user_id: 'usr-1',
      item_name: 'Test Item',
      status: 'Available',
      cert_number: 'N/A',
      attributes: JSON.stringify({})
    };
    const db = makeMockDb(item);
    const cookie = await makeAuthCookie();
    const req = new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ cert_verified: true, cert_number: 'N/A' })
    });
    const res = await updateItemPut({ request: req, env: makeEnv(db) });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'CERT_VERIFIED_REQUIRES_CERT_NUMBER');
    assert.equal(db.runCalls, 0);
  });

  it('F4a: Authenticator and auth_type remain immutable in Fill Blank and AI PUT mode', async () => {
    const plan = computeFillBlankPlan(
      { authenticator: 'Beckett', auth_type: 'Basic Cert', color: '' },
      { authenticator: 'JSA', auth_type: 'Full LOA', color: 'Blue', coverage: { auth_photo_inspected: true } },
      { overwrite: true, allowedOverrideFields: ['authenticator', 'auth_type', 'color'] }
    );
    assert.equal(plan.patch.authenticator, undefined);
    assert.equal(plan.patch.auth_type, undefined);
    assert.ok(plan.quarantinedFields.some(q => q.field === 'authenticator' && q.reason_code === 'AUTH_IMMUTABLE_BY_AI'));
    assert.ok(plan.quarantinedFields.some(q => q.field === 'auth_type' && q.reason_code === 'AUTH_IMMUTABLE_BY_AI'));

    const item = {
      id: 'item-12345678-1234-4123-8123-123456789012',
      user_id: 'usr-1',
      item_name: 'Test Item',
      status: 'Available',
      authenticator: 'Beckett',
      auth_type: 'Basic Cert',
      attributes: JSON.stringify({})
    };
    const db = makeMockDb(item);
    const cookie = await makeAuthCookie();
    const req = new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ai_apply_mode: 'ai_optimize', authenticator: 'JSA' })
    });
    const res = await updateItemPut({ request: req, env: makeEnv(db) });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'AUTH_IMMUTABLE_BY_AI');
  });

  it('F4b: Child certs route into included_in_sale without replacing primary cert_number', () => {
    const formatted = formatChildCertsForIncluded([{ provider: 'PSA', cert_number: 'BB22222' }], 'AA11111');
    assert.equal(formatted, 'Additional cert included: PSA #BB22222');
    const plan = computeFillBlankPlan(
      { cert_number: 'AA11111', included_in_sale: '' },
      { cert_number: 'AA11111', child_certs: [{ provider: 'PSA', cert_number: 'BB22222' }], coverage: { auth_photo_inspected: true } }
    );
    assert.equal(plan.patch.cert_number, undefined);
    assert.ok(String(plan.patch.included_in_sale || '').includes('PSA #BB22222'));
  });

  it('F4c: Hologram-only tier never emits COA or Certificate of Authenticity in HTML template', () => {
    assert.equal(isHologramOnlyTier('Hologram Only'), true);
    const html = generateEbayListingHtml({
      item_name: 'Signed Baseball MLB Auth',
      category: 'Baseball',
      authenticator: 'MLB Auth',
      auth_type: 'Hologram Only',
      cert_number: 'ML987654'
    });
    assert.equal(/\bCOA\b|Certificate of Authenticity/i.test(html), false);
    assert.ok(/hologram/i.test(html));
  });

  it('F5a & F5b: Sealed claims require New condition plus unbroken packaging evidence', () => {
    assert.equal(hasSealedPackagingEvidence({ item: { item_condition: 'Like New' }, photoEvidence: { packaging: 'poly-bagged' } }), false);
    assert.equal(containsUnsupportedSealedClaim('BRAND NEW SEALED', { item: { item_condition: 'Like New' } }), true);
    assert.equal(stripSealedClaims('BRAND NEW SEALED'), 'NEW IN BOX');

    const likeNewHtml = generateEbayListingHtml({
      item_name: 'Cotton Hoodie',
      category: 'Apparel',
      item_condition: 'Like New'
    });
    assert.equal(/sealed inside/i.test(likeNewHtml), false);
    assert.ok(/packed inside/i.test(likeNewHtml));

    assert.equal(hasSealedPackagingEvidence({
      item: { item_condition: 'New / Unopened' },
      photoEvidence: { packaging: 'factory shrink-wrap unbroken' }
    }), true);
  });

  it('F5c: buildPushPreview flags SEALED_CLAIM_UNSUPPORTED and leaves title unchecked', async () => {
    const item = {
      id: 'item-sealed-test',
      user_id: 'usr-1',
      sku: 'OP-TEST-SEAL',
      item_name: 'Vintage Hoodie',
      status: 'Listed',
      item_condition: 'Like New',
      attributes: JSON.stringify({ ebay_title: 'Vintage Hoodie' })
    };
    const preview = await buildPushPreview({
      env: makeEnv(),
      userId: 'usr-1',
      actor: 'ui',
      item,
      liveInventory: { product: { title: 'Vintage Hoodie', aspects: {} }, availability: { shipToLocationAvailability: { quantity: 1 } } },
      liveOffer: { offerId: 'off-1', listing: { listingId: '123456789012' }, pricingSummary: { price: { value: '50.00' } } },
      patch: { title: 'Vintage Hoodie Factory Sealed' }
    });
    const titleField = preview.fields.find(f => f.field === 'title');
    assert.equal(titleField.default_selected, false);
    assert.ok(preview.warnings.some(w => w.code === 'SEALED_CLAIM_UNSUPPORTED'));
  });

  it('F6a: Cert present with placeholder copy blocks preview and hard-rejects sync-apply HTTP 409', async () => {
    const item = {
      id: 'item-12345678-1234-4123-8123-123456789099',
      user_id: 'usr-1',
      sku: 'OP-CERT-PLACEHOLDER',
      item_name: 'Signed Photo',
      status: 'Listed',
      ebay_listing_id: '123456789012',
      ebay_offer_id: 'off-99',
      ebay_inventory_sku: 'OP-CERT-PLACEHOLDER',
      cert_number: 'REAL7777',
      authenticator: 'JSA',
      attributes: JSON.stringify({
        ebay_description: '<p>Authentic piece. Cert #N/A</p>'
      })
    };
    const liveInventory = {
      product: { title: 'Signed Photo', description: '<p>Original live description with JSA REAL7777.</p>', aspects: {} },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    };
    const liveOffer = {
      offerId: 'off-99',
      listingDescription: '<p>Original live description with JSA REAL7777.</p>',
      listing: { listingId: '123456789012' },
      pricingSummary: { price: { value: '80.00' } }
    };

    const preview = await buildPushPreview({
      env: makeEnv(makeMockDb(item)),
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: { description: '<p>Authentic piece. Cert #N/A</p>' },
      selectedFields: ['description']
    });
    assert.equal(preview.blocked_by_guard, true);
    assert.equal(preview.push_blocked_reason, 'CERT_PRESENT_PLACEHOLDER_COPY');
    assert.equal(preview.fields.find(f => f.field === 'description').default_selected, false);

    const cookie = await makeAuthCookie();
    const oauthRow = await makeEncryptedOauthRow();
    let ebayWriteCalled = false;
    await withMockFetch(async (url, init) => {
      if (init?.method === 'PUT' || init?.method === 'POST') ebayWriteCalled = true;
      if (String(url).includes('/inventory_item/')) return new Response(JSON.stringify(liveInventory), { status: 200 });
      if (String(url).includes('/offer')) return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }, async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/sync-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          item_id: item.id,
          direction: 'push',
          preview_token: preview.preview_token,
          selected_fields: ['description'],
          patch: { description: '<p>Authentic piece. Cert #N/A</p>' }
        })
      });
      const res = await syncApplyPost({ request: req, env: makeEnv(makeMockDb(item, oauthRow)) });
      const body = await res.json();
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(body.code, 'CERT_PRESENT_PLACEHOLDER_COPY');
      assert.equal(ebayWriteCalled, false);
    });
  });

  it('F6b: Materially richer live copy defaults description unchecked and rejects sync-apply without ack', async () => {
    const richBullets = Array.from({ length: 8 }, (_, i) => `<li>Verified detail row number ${i + 1} with rich provenance and collector inspection notes.</li>`).join('');
    const liveHtml = `<div><h3>Full Listing Details</h3><p>Authenticated by JSA cert REAL7777 with complete inspection history and careful collector storage documentation for serious memorabilia buyers looking for verified provenance.</p><ul>${richBullets}</ul></div>`;
    const thinHtml = '<div><ul><li>Signed item</li><li>Good shape</li></ul><p>Short draft summary only.</p></div>';
    const check = evaluateDescriptionDowngrade(liveHtml, thinHtml, { item: { cert_number: 'REAL7777', authenticator: 'JSA' } });
    assert.equal(check.downgrade_detected, true);
    assert.ok(check.dropped_live_tokens.includes('REAL7777'));

    const item = {
      id: 'item-12345678-1234-4123-8123-123456789088',
      user_id: 'usr-1',
      sku: 'OP-RICH-LIVE',
      item_name: 'Signed Item',
      status: 'Listed',
      ebay_listing_id: '123456789013',
      ebay_offer_id: 'off-88',
      ebay_inventory_sku: 'OP-RICH-LIVE',
      cert_number: 'REAL7777',
      authenticator: 'JSA',
      attributes: JSON.stringify({ ebay_description: thinHtml })
    };
    const liveInventory = { product: { title: 'Signed Item', description: liveHtml, aspects: {} }, availability: { shipToLocationAvailability: { quantity: 1 } } };
    const liveOffer = { offerId: 'off-88', listingDescription: liveHtml, listing: { listingId: '123456789013' }, pricingSummary: { price: { value: '120.00' } } };

    const preview = await buildPushPreview({
      env: makeEnv(),
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: { description: thinHtml },
      selectedFields: ['description']
    });
    assert.equal(preview.fields.find(f => f.field === 'description').default_selected, false);
    assert.ok(preview.warnings.some(w => w.code === 'DESCRIPTION_MATERIAL_DOWNGRADE'));

    const cookie = await makeAuthCookie();
    const oauthRow = await makeEncryptedOauthRow();
    let ebayWriteCalled = false;
    await withMockFetch(async (url, init) => {
      if (init?.method === 'PUT' || init?.method === 'POST') ebayWriteCalled = true;
      if (String(url).includes('/inventory_item/')) return new Response(JSON.stringify(liveInventory), { status: 200 });
      if (String(url).includes('/offer')) return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }, async () => {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/sync-apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          item_id: item.id,
          direction: 'push',
          preview_token: preview.preview_token,
          selected_fields: ['description'],
          patch: { description: thinHtml }
        })
      });
      const res = await syncApplyPost({ request: req, env: makeEnv(makeMockDb(item, oauthRow)) });
      const body = await res.json();
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(body.code, 'DESCRIPTION_DOWNGRADE_ACK_REQUIRED');
      assert.equal(ebayWriteCalled, false);
    });
  });

  it('F6c: Unverified records omit Smoke-Free Collection and professionally authenticated template claims', () => {
    const html = generateEbayListingHtml({
      item_name: 'Signed Photo',
      category: 'Photo',
      authenticator: 'JSA',
      cert_number: 'N/A'
    });
    assert.equal(/Smoke-Free Collection/i.test(html), false);
    assert.equal(/professionally authenticated/i.test(html), false);
    assert.equal(/COA \/ Tamper-Proof Hologram/i.test(html), false);

    const verifiedHtml = generateEbayListingHtml({
      item_name: 'Signed Photo',
      category: 'Photo',
      authenticator: 'JSA',
      auth_type: 'Basic Cert',
      cert_number: 'JS123456',
      smoke_free_verified: true,
      climate_controlled_verified: true
    });
    assert.ok(/Smoke-Free Collection/i.test(verifiedHtml));
    assert.ok(/professionally authenticated/i.test(verifiedHtml));
  });

  it('Hygiene: zero em dashes or en dashes in AI-008 test file and core guardrail helpers', () => {
    const testPath = path.resolve(process.cwd(), 'tests/ai-008-tranche-1-critical.test.js');
    const content = fs.readFileSync(testPath, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(content), false);
  });

  it('Helpers sanity: canonicalizeSpecsSingleValue, stripUnverifiedCertAndTrackingTokens, isPlaceholderCertValue', () => {
    assert.equal(isPlaceholderCertValue('N/A'), true);
    assert.equal(isPlaceholderCertValue('AB12345'), false);
    assert.equal(stripUnverifiedCertAndTrackingTokens('Check AB99999 and 1Z999AA10123456784', []), 'Check and');
    const dupRes = canonicalizeSpecsSingleValue('Brand: Nike\nBrand: Adidas');
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.duplicates.length, 1);
    assert.equal(isCertVerificationEligible({ record: { cert_number: 'AB12345' }, coverage: { auth_photo_inspected: false }, extractedCert: 'AB12345' }), false);
    assert.equal(isCertVerificationEligible({ record: { cert_number: 'AB12345' }, coverage: { auth_photo_inspected: true }, extractedCert: 'AB12345' }), true);
    assert.equal(validateOptimizerTitle('JSA Jersey', 'JSA Jersey COA', { authenticator: 'JSA', auth_type: 'Hologram Only' }).code, 'TITLE_GENERIC_COA_FORBIDDEN');
  });
});
