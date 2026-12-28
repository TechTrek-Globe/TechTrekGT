import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  hasInspectedAuthPhotoType,
  summarizePhotoCoverage,
  isCertVerificationEligible,
  detectPlaceholderInCopyWhenCertExists,
  enforceWriteTimeAspectSemantics,
  validateOptimizerTitle,
  isInkBrandInferredWithoutEvidence
} from '../src/utils/aiGuardrails.js';
import { detectAspectValueCorruption } from '../src/utils/ebayAspectsForm.js';
import { extractItemDetailsFromPhotos } from '../functions/api/ai/generate-ebay-details.js';
import { buildPushPreview } from '../functions/utils/syncPreview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { getListedCountsBreakdown } from '../functions/api/ebay/reconcile-inventory.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const SECRET = 'test-secret-ai-008-muse-hold-1234567890';
const ENC_KEY = 'test-enc-key-ai-008-muse-hold-32-bytes!!!!';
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
              access_token_exp: Date.now() + 3600_000,
              refresh_token_exp: Date.now() + 86400_000,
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
    GEMINI_API_KEY: 'test-gemini-key-muse-hold'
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

describe('AI-008 MUSE HOLD Remediation Regressions', () => {
  it('High 1 / Issue 3: server-side auth-photo gate rejects circular auth_photo_inspected=true on front-only/partial photos', () => {
    assert.equal(hasInspectedAuthPhotoType(['front']), false);
    assert.equal(hasInspectedAuthPhotoType(['front', 'back']), false);
    assert.equal(hasInspectedAuthPhotoType(['no_auth_sticker']), false);
    assert.equal(hasInspectedAuthPhotoType(['missing_coa']), false);
    assert.equal(hasInspectedAuthPhotoType(['front', 'auth_sticker']), true);
    assert.equal(hasInspectedAuthPhotoType(['coa']), true);

    const frontOnly = summarizePhotoCoverage({
      totalAvailable: 1,
      inspectedCount: 1,
      photoTypes: ['front'],
      authPhotoInspected: true
    });
    assert.equal(frontOnly.auth_photo_inspected, false);
    assert.equal(frontOnly.auth_photo_claim_rejected, true);

    const truncatedTag = summarizePhotoCoverage({
      totalAvailable: 2,
      inspectedCount: 1,
      photoTypes: ['front', 'auth_sticker'],
      authPhotoInspected: true
    });
    assert.equal(truncatedTag.auth_photo_inspected, false);
    assert.equal(truncatedTag.auth_photo_claim_rejected, true);

    const emptyTypes = summarizePhotoCoverage({
      totalAvailable: 2,
      inspectedCount: 2,
      photoTypes: [],
      authPhotoInspected: true
    });
    assert.equal(emptyTypes.auth_photo_inspected, false);
    assert.equal(emptyTypes.auth_photo_claim_rejected, true);

    const explicitFalseOnAuth = summarizePhotoCoverage({
      totalAvailable: 2,
      inspectedCount: 2,
      photoTypes: ['front', 'auth_sticker'],
      authPhotoInspected: false
    });
    assert.equal(explicitFalseOnAuth.auth_photo_inspected, false);
    assert.equal(explicitFalseOnAuth.auth_photo_claim_rejected, false);

    assert.equal(isCertVerificationEligible({
      record: { cert_number: 'AB12345' },
      coverage: { auth_photo_inspected: true, inspected_photo_types: ['front'] },
      extractedCert: 'AB12345'
    }), false);
    assert.equal(isCertVerificationEligible({
      record: { cert_number: 'AB12345' },
      coverage: { auth_photo_inspected: true, inspected_photo_types: ['auth_sticker'] },
      extractedCert: 'AB12345',
      nameMismatch: true
    }), false);
    assert.equal(isCertVerificationEligible({
      record: { cert_number: 'AB12345' },
      coverage: { auth_photo_inspected: true, inspected_photo_types: ['auth_sticker'] },
      extractedCert: 'AB12345',
      certWithheld: true
    }), false);
  });

  it('High 1 / Issue 3: extractItemDetailsFromPhotos withholds cert and sets verification_eligible=false on front-only hallucination', async () => {
    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'Signed Jersey AB98765',
      category: 'Jersey',
      authenticator: 'JSA',
      auth_type: 'Basic Cert',
      cert_number: 'AB98765',
      description: 'Verified authentic cert #AB98765.',
      features: ['JSA cert AB98765 verified'],
      specs: { 'Certification Number': 'AB98765', Color: 'Black' },
      photo_types: ['front'],
      auth_photo_inspected: true
    }), async () => {
      const res = await extractItemDetailsFromPhotos(makeEnv(), {
        images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }]
      });
      assert.equal(res.coverage.auth_photo_inspected, false);
      assert.equal(res.coverage.auth_photo_claim_rejected, true);
      assert.equal(res.cert_fill_blocked, true);
      assert.equal(res.cert_withheld, true);
      assert.equal(res.verification_eligible, false);
      assert.equal(res.extracted.cert_number, '');
      assert.equal(res.extracted.authenticator, '');
      assert.equal(res.extracted.auth_type, '');
      assert.equal(/AB98765/.test(res.extracted.title), false);
      assert.equal(/AB98765/.test(res.extracted.description), false);
      assert.equal(/AB98765/.test(JSON.stringify(res.extracted.specs)), false);
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'AUTH_PHOTO_UNINSPECTED'));
    });
  });

  it('High 1 / Issue 3: photo_evidence saying not visible and signer name OCR mismatch both force verification_eligible=false', async () => {
    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'John Doe Signed Jersey AB11111',
      category: 'Jersey',
      athlete: 'John Doe',
      authenticator: 'JSA',
      cert_number: 'AB11111',
      photo_types: ['front', 'auth_sticker'],
      auth_photo_inspected: true,
      photo_evidence: { cert_number: 'Cert sticker is not visible in the front photo' }
    }), async () => {
      const res = await extractItemDetailsFromPhotos(makeEnv(), {
        images: [
          { mimeType: 'image/png', data: TINY_PNG_B64 },
          { mimeType: 'image/png', data: TINY_PNG_B64 }
        ],
        existingRecord: { cert_number: 'AB11111', athlete_person: 'John Doe' }
      });
      assert.equal(res.coverage.auth_photo_inspected, false);
      assert.equal(res.cert_withheld, true);
      assert.equal(res.verification_eligible, false);
      assert.equal(res.extracted.cert_number, '');
    });

    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'Jon Doe Signed Jersey AB11111',
      category: 'Jersey',
      athlete: 'Jon Doe',
      authenticator: 'JSA',
      cert_number: 'AB11111',
      photo_types: ['auth_sticker'],
      auth_photo_inspected: true
    }), async () => {
      const res = await extractItemDetailsFromPhotos(makeEnv(), {
        images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }],
        existingRecord: { cert_number: 'AB11111', athlete_person: 'John Doe' }
      });
      assert.equal(res.cert_withheld, true);
      assert.equal(res.verification_eligible, false);
      assert.equal(res.extracted.cert_number, '');
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'NAME_OCR_MISMATCH'));
    });
  });

  it('High 2 / Issue 6: expanded placeholder detectors block all four required phrases plus HTML tag splits', async () => {
    const phrases = [
      'Cert # not recorded',
      'Certificate number not recorded',
      'Certification: Not recorded',
      'No cert number recorded',
      '<li><strong>Cert #</strong> not recorded</li>',
      '<p><span>Certification:</span> <em>Not recorded</em></p>'
    ];
    for (const phrase of phrases) {
      const check = detectPlaceholderInCopyWhenCertExists(
        { cert_number: 'REAL9999' },
        {},
        `<div>${phrase}</div>`
      );
      assert.equal(check.blocked, true, `Expected blocked for: ${phrase}`);
      assert.equal(check.code, 'CERT_PRESENT_PLACEHOLDER_COPY');
    }

    const item = {
      id: 'item-12345678-1234-4123-8123-123456789077',
      user_id: 'usr-1',
      sku: 'OP-ISSUE6-MH',
      item_name: 'Signed Photo',
      status: 'Listed',
      ebay_listing_id: '123456789077',
      ebay_offer_id: 'off-77',
      ebay_inventory_sku: 'OP-ISSUE6-MH',
      cert_number: 'REAL9999',
      authenticator: 'JSA',
      attributes: JSON.stringify({ ebay_description: '<p>No cert number recorded</p>' })
    };
    const liveInventory = {
      product: { title: 'Signed Photo', description: '<p>Live copy with JSA REAL9999.</p>', aspects: {} },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    };
    const liveOffer = {
      offerId: 'off-77',
      listingDescription: '<p>Live copy with JSA REAL9999.</p>',
      listing: { listingId: '123456789077' },
      pricingSummary: { price: { value: '90.00' } }
    };

    const preview = await buildPushPreview({
      env: makeEnv(makeMockDb(item)),
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: { description: '<p>No cert number recorded</p>' },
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
          patch: { description: '<p>No cert number recorded</p>' }
        })
      });
      const res = await syncApplyPost({ request: req, env: makeEnv(makeMockDb(item, oauthRow)) });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.equal(body.code, 'CERT_PRESENT_PLACEHOLDER_COPY');
      assert.equal(ebayWriteCalled, false);
    });
  });

  it('Issue 7: BottleBuddies Brand false-positive cleared and Genre: Other flagged in push preview', async () => {
    assert.deepEqual(detectAspectValueCorruption('Brand', 'BottleBuddies'), []);
    assert.deepEqual(detectAspectValueCorruption('Brand', 'AcmeWidgets', { recordValue: 'AcmeWidgets' }), []);
    assert.equal(detectAspectValueCorruption('Player', 'MikeSingletary', { recordValue: 'Mike Singletary' }).length, 1);
    assert.equal(detectAspectValueCorruption('Type', 'TumblerHugger').length, 1);

    const item = {
      id: 'item-bb-genre',
      user_id: 'usr-1',
      sku: 'OP-261023-JMXA',
      item_name: 'BottleBuddies Tumbler Hugger',
      brand: 'BottleBuddies',
      status: 'Listed',
      ebay_listing_id: '222333444555',
      ebay_offer_id: 'off-bb',
      ebay_inventory_sku: 'OP-261023-JMXA',
      attributes: JSON.stringify({
        brand: 'BottleBuddies',
        ebay_aspects: { Brand: ['BottleBuddies'], Genre: ['Other'] }
      })
    };
    const preview = await buildPushPreview({
      env: makeEnv(makeMockDb(item)),
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory: {
        sku: 'OP-261023-JMXA',
        product: { title: item.item_name, aspects: { Brand: ['BottleBuddies'] } }
      },
      liveOffer: {
        offerId: 'off-bb',
        listing: { listingId: '222333444555' },
        pricingSummary: { price: { value: '25.00' } }
      },
      patch: { aspects: { Brand: ['BottleBuddies'], Genre: ['Other'] } },
      selectedFields: ['aspects']
    });
    assert.equal(preview.warnings.some(w => w.code === 'ASPECT_VALUE_CORRUPT'), false);
    assert.equal(preview.warnings.some(w => w.code === 'PLACEHOLDER_GENRE_ASPECT'), true);
    assert.equal(preview.classification.warnings.some(w => w.code === 'PLACEHOLDER_GENRE_ASPECT'), true);
    assert.equal(preview.fields.find(f => f.field === 'aspects').default_selected, false);
  });

  it('Issue 9, 15, and 19: semantic Genre/Brand guard, ink_brand evidence gate, and ampersand title normalization', async () => {
    const sem = enforceWriteTimeAspectSemantics({
      item: { item_name: 'Coldplay CD Insert', sport_genre: 'Alternative' },
      aspects: { Brand: ['Unbranded'], Genre: ['Other'], Sport: ['NFL'] }
    });
    assert.equal(sem.ok, false);
    assert.equal(sem.cleanedAspects.Brand, undefined);
    assert.equal(sem.cleanedAspects.Genre, undefined);

    assert.equal(isInkBrandInferredWithoutEvidence('Sharpie', {}, false), true);
    await withMockFetch(async () => geminiJsonResponse({
      item_type: 'autographed_apparel',
      title: 'Signed Jersey',
      category: 'Jersey',
      ink_color: 'Black Sharpie',
      ink_brand: 'Sharpie',
      photo_types: ['front']
    }), async () => {
      const res = await extractItemDetailsFromPhotos(makeEnv(), {
        images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }]
      });
      assert.equal(res.extracted.ink_brand || '', '');
      assert.ok(res.quarantined_fields.some(q => q.reason_code === 'INK_BRAND_UNSUPPORTED'));
    });

    const lockedItem = {
      id: 'item-12345678-1234-4123-8123-123456789066',
      user_id: 'usr-1',
      item_name: 'Signed Photo',
      status: 'Available',
      attributes: JSON.stringify({ ink_color: 'Blue Sharpie', ink_brand: 'Sharpie' })
    };
    const db = makeMockDb(lockedItem);
    const cookie = await makeAuthCookie();
    const lockRes = await updateItemPut({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${lockedItem.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ai_apply_mode: 'ai_optimize', attributes: { ink_color: 'Red Sharpie' } })
      }),
      env: makeEnv(db)
    });
    assert.equal(lockRes.status, 409);
    const lockBody = await lockRes.json();
    assert.equal(lockBody.code, 'INK_FIELD_LOCKED');

    const okSameInk = await updateItemPut({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${lockedItem.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ai_apply_mode: 'ai_optimize', attributes: { ink_color: 'blue sharpie' } })
      }),
      env: makeEnv(makeMockDb(lockedItem))
    });
    assert.equal(okSameInk.status, 200);

    const ampCheck = validateOptimizerTitle(
      'Rock & Roll Hall Signed Photo',
      'Rock and Roll Hall Signed Photo',
      { team_or_band: 'Rock & Roll' }
    );
    assert.equal(ampCheck.ok, true);
  });

  it('Issue 15: PUT /api/items/:id dry_run treats case-only ink_color as no_changes while real color change diffs', async () => {
    const item = {
      id: 'item-12345678-1234-4123-8123-123456789088',
      user_id: 'usr-1',
      item_name: 'Signed Photo',
      status: 'Available',
      est_shipping_cost: 6.95,
      quantity: 1,
      prep_status: 'Ready',
      item_type: 'autographed_photo_print',
      addon_cost: 0,
      attributes: JSON.stringify({ ink_color: 'Black' })
    };
    const cookie = await makeAuthCookie();

    for (const payloadBody of [
      { dry_run: true, ink_color: 'black' },
      { dry_run: true, ink_color: 'BLACK' },
      { dry_run: true, attributes: { ink_color: 'BLACK' } }
    ]) {
      const res = await updateItemPut({
        request: new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify(payloadBody)
        }),
        env: makeEnv(makeMockDb(item))
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.dry_run, true);
      assert.equal(body.no_changes, true);
      assert.equal(body.changed.includes('ink_color'), false);
    }

    const diffRes = await updateItemPut({
      request: new Request(`https://techtrekgt.com/outpost/api/items/${item.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ dry_run: true, ink_color: 'Blue' })
      }),
      env: makeEnv(makeMockDb(item))
    });
    assert.equal(diffRes.status, 200);
    const diffBody = await diffRes.json();
    assert.equal(diffBody.dry_run, true);
    assert.equal(diffBody.no_changes, false);
    assert.equal(diffBody.changed.includes('ink_color'), true);
  });

  it('Issue 21: getListedCountsBreakdown includes Listed bundle child OP-261107-S3G9 without eBay ID', async () => {
    const listedWithIds = Array.from({ length: 29 }, (_, idx) => ({
      id: `item-listed-${idx + 1}`,
      sku: `OP-TEST-${String(idx + 1).padStart(2, '0')}`,
      item_name: `Listed Item ${idx + 1}`,
      status: 'Listed',
      listing_status: 'Active',
      current_list_price: 50,
      ebay_listing_id: `9990000000${String(idx + 1).padStart(2, '0')}`,
      ebay_offer_id: `off-${idx + 1}`,
      ebay_inventory_sku: `OP-TEST-${String(idx + 1).padStart(2, '0')}`,
      bundle_parent_id: null
    }));
    const bundleChild = {
      id: 'item-rosas-s3g9',
      sku: 'OP-261107-S3G9',
      item_name: 'Raul Rosas Jr. Signed Glove',
      status: 'Listed',
      listing_status: 'Active',
      current_list_price: 0,
      ebay_listing_id: null,
      ebay_offer_id: null,
      ebay_inventory_sku: null,
      bundle_parent_id: 'item-listed-1'
    };
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async all() {
                return { results: [...listedWithIds, bundleChild] };
              }
            };
          }
        };
      }
    };

    const breakdown = await getListedCountsBreakdown(db, 'usr-1');
    assert.equal(breakdown.listed_total, 30);
    assert.equal(breakdown.listed_with_ebay_id, 29);
    assert.equal(breakdown.listed_without_ebay_id, 1);
    assert.equal(breakdown.push_sku_eligible, 29);
    assert.equal(breakdown.excluded_items.length, 1);
    assert.equal(breakdown.excluded_items[0].sku, 'OP-261107-S3G9');
    assert.equal(breakdown.excluded_items[0].bundle_parent_id, 'item-listed-1');
    assert.equal(breakdown.data_warnings.length, 1);
    assert.match(breakdown.data_warnings[0].message, /OP-261107-S3G9/);
    assert.equal(breakdown.push_sku_ineligible.length, 1);
    assert.equal(breakdown.push_sku_ineligible[0].sku, 'OP-261107-S3G9');
  });

  it('Hygiene: zero em dashes or en dashes in this test file', () => {
    const content = fs.readFileSync(path.resolve('tests/ai-008-muse-hold-remediation.test.js'), 'utf8');
    assert.equal(/[\u2013\u2014]/.test(content), false);
  });
});
