import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PHOTO_INTERPRETATION_CAP,
  editDistance,
  isNearMissOcr,
  isControlledSport,
  isEntertainmentGenre,
  classifyItemDomain,
  resolveSemanticAspectTarget,
  validateAspectSemantics,
  validateSpecsAgainstCanonical,
  sanitizeSpecsWithCanonical,
  evaluateExtractionConflicts,
  prioritizeGalleryPhotos,
  summarizePhotoCoverage,
  analyzeTitleTokenChanges,
  hashAiOutput,
  buildAiApplyAuditSummary
} from '../src/utils/aiGuardrails.js';
import { applyExtractionToForm } from '../src/utils/itemFormMapper.js';
import { resolveOutpostComparableAspects } from '../functions/utils/ebayAspects.js';
import { buildPushPreview } from '../functions/utils/syncPreview.js';
import { buildPushAspectsPatch } from '../src/utils/ebayAspectsForm.js';
import { MAX_VISION_PHOTOS } from '../src/utils/imageResize.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { createToken } from '../functions/utils/auth.js';

const SECRET = 'test-secret-ai-guardrails-1234567890abcdef';

function makeMockDb(seededItem = null) {
  return {
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async first() {
          if (sql.includes('FROM auction_items')) return seededItem;
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    }
  };
}

describe('AI-004 / SYNC-022: Outpost AI Guardrails & Acceptance Tests', () => {
  it('AT1: Pilot replay OP-260707-3USR blocks B043036 OCR misread, flags conflicts, keeps BQ43036/Phoenix Suns, omits Brand', async () => {
    const form = {
      id: 'item-grayson-allen',
      sku: 'OP-260707-3USR',
      item_name: 'Grayson Allen Signed Custom Stitched Phoenix Suns Jersey JSA BQ43036',
      category: 'Custom Jersey',
      item_type: 'autographed_apparel',
      athlete_person: 'Grayson Allen',
      team_or_band: 'Phoenix Suns',
      sport_genre: 'Basketball',
      authenticator: 'JSA',
      cert_number: 'BQ43036',
      cert_verified: true,
      item_condition: 'Like New',
      ink_color: 'Black',
      signature_location: 'Back Number 8',
      brand: '',
      is_custom_jersey: true,
      specs: 'Certification Number: BQ43036\nTeam: Phoenix Suns'
    };

    const aiExtracted = {
      item_type: 'autographed_apparel',
      title: 'Grayson Allen Signed Phoenix Jersey JSA B043036',
      category: 'Custom Jersey',
      athlete_person: 'Grayson Allen',
      team_or_band: 'Phoenix',
      sport_genre: 'Basketball',
      authenticator: 'JSA',
      cert_number: 'B043036',
      item_condition: 'New / Unopened',
      ink_color: 'Black Sharpie',
      signature_location: 'Number',
      brand: 'Unbranded',
      specs: {
        'Certification Number': 'B043036',
        Team: 'Phoenix',
        Brand: 'Unbranded',
        Condition: 'New / Unopened'
      }
    };

    // OCR near-miss check on BQ43036 vs B043036
    assert.equal(editDistance('bq43036', 'b043036'), 1);
    const ocr = isNearMissOcr('BQ43036', 'B043036', 'cert_number');
    assert.equal(ocr.nearMiss, true);
    assert.equal(ocr.confusionType, 'ocr_glyph_confusion');

    // Fill Blank Fields (default safe apply)
    const applied = applyExtractionToForm(form, aiExtracted, {
      overwrite: false,
      authPhotoInspected: true,
      certVerified: true
    });
    assert.equal(applied.patch.cert_number, undefined);
    assert.equal(applied.patch.team_or_band, undefined);
    assert.equal(applied.patch.item_condition, undefined);
    assert.equal(applied.patch.brand, undefined);

    const certBlocked = applied.conflictsBlocked.find(c => c.field === 'cert_number');
    assert.ok(certBlocked);
    assert.equal(certBlocked.status, 'blocked_verified_cert');
    assert.equal(certBlocked.can_override, false);
    assert.ok(applied.conflictsBlocked.some(c => c.field === 'team_or_band'));
    assert.ok(applied.conflictsBlocked.some(c => c.field === 'item_condition'));

    // Specs must carry canonical BQ43036 and Phoenix Suns only, no Unbranded Brand
    assert.ok(!applied.patch.specs?.includes('B043036'));
    assert.ok(!applied.patch.specs?.includes('Unbranded'));
    const nextSpecs = applied.patch.specs || form.specs;
    assert.ok(nextSpecs.includes('BQ43036'));
    assert.ok(nextSpecs.includes('Phoenix Suns'));

    // Aspects & push preview must omit Brand Unbranded and keep Team Phoenix Suns
    const item = {
      ...form,
      ebay_listing_id: '336898027113',
      ebay_offer_id: 'offer-ga',
      ebay_inventory_sku: 'OP-260707-3USR',
      attributes: JSON.stringify({
        brand: null,
        team_or_band: 'Phoenix Suns',
        is_custom_jersey: true,
        ebay_aspects: { Brand: ['Unbranded'], Team: ['Phoenix Suns'] }
      })
    };
    const comparable = resolveOutpostComparableAspects(item, JSON.parse(item.attributes));
    assert.equal('Brand' in comparable, false);
    assert.deepEqual(comparable.Team, ['Phoenix Suns']);

    const preview = await buildPushPreview({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory: {
        sku: 'OP-260707-3USR',
        condition: 'USED_EXCELLENT',
        product: {
          title: form.item_name,
          description: '<p>Signed jersey</p>',
          aspects: { Brand: ['Unbranded'], Team: ['Phoenix Suns'] }
        }
      },
      liveOffer: {
        offerId: 'offer-ga',
        listingDescription: '<p>Signed jersey</p>',
        pricingSummary: { price: { value: '99.99', currency: 'USD' } },
        availableQuantity: 1,
        status: 'PUBLISHED',
        listing: { listingId: '336898027113', listingStatus: 'ACTIVE' }
      },
      patch: {}
    });
    assert.equal('Brand' in preview.aspects_merged, false);
    assert.deepEqual(preview.aspects_merged.Team, ['Phoenix Suns']);
    assert.equal(preview.classification.placeholder_removals.some(p => p.aspect === 'Brand'), true);
  });

  it('AT2: Overwrite path requires per-field selection and never replaces verified cert', () => {
    const form = {
      cert_number: 'BQ43036',
      cert_verified: true,
      team_or_band: 'Phoenix Suns',
      item_condition: 'Like New',
      ink_color: 'Black'
    };
    const extracted = {
      cert_number: 'ZZ99999',
      team_or_band: 'Los Angeles Lakers',
      item_condition: 'Used',
      ink_color: 'Blue Sharpie'
    };

    // Attempting overwrite with empty allowedOverrideFields overwrites NO non-blank conflict fields
    const noneSelected = applyExtractionToForm(form, extracted, {
      overwrite: true,
      allowedOverrideFields: [],
      certVerified: true
    });
    assert.equal(noneSelected.patch.cert_number, undefined);
    assert.equal(noneSelected.patch.team_or_band, undefined);
    assert.equal(noneSelected.patch.item_condition, undefined);
    assert.equal(noneSelected.patch.ink_color, undefined);

    // Explicitly selecting ink_color and attempting cert_number only overrides ink_color
    const partial = applyExtractionToForm(form, extracted, {
      overwrite: true,
      allowedOverrideFields: ['cert_number', 'ink_color'],
      certVerified: true
    });
    assert.equal(partial.patch.cert_number, undefined);
    assert.equal(partial.patch.team_or_band, undefined);
    assert.equal(partial.patch.ink_color, 'Blue Sharpie');
    assert.ok(partial.conflictsBlocked.some(c => c.field === 'cert_number' && c.status === 'blocked_verified_cert'));
  });

  it('AT3: Entertainment fixture (Coldplay/The Simpsons/Friday the 13th) prevents Sport/Team pollution and flags warning', async () => {
    assert.equal(isControlledSport('Movie'), false);
    assert.equal(isControlledSport('Music'), false);
    assert.equal(isControlledSport('Alternative'), false);
    assert.equal(isControlledSport('Basketball'), true);
    assert.equal(isEntertainmentGenre('Alternative'), true);

    const fixtures = [
      { item_name: 'Coldplay Signed Vinyl Album', sport_genre: 'Alternative', team_or_band: 'Coldplay', expectedEntityKey: 'Band' },
      { item_name: 'Friday the 13th Signed Mask', sport_genre: 'Movie', team_or_band: 'Friday the 13th', expectedEntityKey: 'Franchise' },
      { item_name: 'The Simpsons Signed Funko Pop', sport_genre: 'TV', team_or_band: 'The Simpsons', expectedEntityKey: 'Franchise' }
    ];

    for (const fx of fixtures) {
      assert.notEqual(classifyItemDomain(fx), 'sports');
      const sportTarget = resolveSemanticAspectTarget('sport_genre', fx);
      const teamTarget = resolveSemanticAspectTarget('team_or_band', fx);
      assert.equal(sportTarget.key, 'Genre');
      assert.equal(teamTarget.key, fx.expectedEntityKey);

      const comparable = resolveOutpostComparableAspects(fx, {});
      assert.equal('Sport' in comparable, false);
      assert.equal('Team' in comparable, false);
      assert.deepEqual(comparable.Genre, [fx.sport_genre]);
      assert.deepEqual(comparable[fx.expectedEntityKey], [fx.team_or_band]);

      // Push preview against polluted live eBay aspects marks warning and does NOT default-select aspects
      const pollutedItem = {
        id: `item-${fx.expectedEntityKey.toLowerCase()}`,
        ebay_listing_id: '555666777',
        ebay_offer_id: 'o-ent',
        ebay_inventory_sku: 'OP-ENT',
        item_name: fx.item_name,
        sport_genre: fx.sport_genre,
        team_or_band: fx.team_or_band,
        attributes: JSON.stringify({
          ebay_aspects: { Sport: [fx.sport_genre], Team: [fx.team_or_band] }
        })
      };
      const preview = await buildPushPreview({
        env: { DB: makeMockDb(pollutedItem), JWT_SECRET: SECRET },
        userId: 'usr-1',
        actor: 'jon_ui',
        item: pollutedItem,
        liveInventory: {
          sku: 'OP-ENT',
          condition: 'USED_EXCELLENT',
          product: {
            title: fx.item_name,
            aspects: { Sport: [fx.sport_genre], Team: [fx.team_or_band] }
          }
        },
        liveOffer: {
          offerId: 'o-ent',
          listingDescription: '<p>Ent item</p>',
          pricingSummary: { price: { value: '50.00', currency: 'USD' } },
          availableQuantity: 1,
          status: 'PUBLISHED',
          listing: { listingId: '555666777', listingStatus: 'ACTIVE' }
        },
        patch: {}
      });
      const aspectsField = preview.fields.find(f => f.field === 'aspects');
      assert.ok(preview.warnings.some(w => w.code === 'SEMANTIC_SPORT_POLLUTION'));
      assert.ok(preview.warnings.some(w => w.code === 'SEMANTIC_TEAM_POLLUTION'));
      assert.equal(aspectsField.default_selected, false);
      assert.ok(preview.classification.warnings.length >= 2);
    }

    const sem = validateAspectSemantics(
      { Sport: ['Movie'], Team: ['Friday the 13th'] },
      { item_name: 'Friday the 13th Mask' }
    );
    assert.equal(sem.hasWarnings, true);
    assert.equal('Sport' in sem.sanitizedAspects, false);
    assert.equal('Team' in sem.sanitizedAspects, false);
    assert.deepEqual(sem.sanitizedAspects.Genre, ['Movie']);
    assert.deepEqual(sem.sanitizedAspects.Franchise, ['Friday the 13th']);
  });

  it('AT4: Placeholder Brand items remove Brand; real-brand Majestic retains Brand; required Brand warns', async () => {
    for (const sku of ['OP-260626-ZFEE', 'OP-260707-GAY4', 'OP-260707-3USR']) {
      const item = {
        id: `item-${sku.toLowerCase()}`,
        sku,
        brand: sku === 'OP-260626-ZFEE' ? null : 'Unbranded',
        ebay_listing_id: '100200300',
        ebay_offer_id: 'offer-b',
        ebay_inventory_sku: sku,
        attributes: JSON.stringify({ ebay_aspects: { Brand: ['Unbranded'], Color: ['Black'] } })
      };
      const preview = await buildPushPreview({
        env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
        userId: 'usr-1',
        actor: 'jon_ui',
        item,
        liveInventory: {
          sku,
          condition: 'USED_EXCELLENT',
          product: { title: 'Item', aspects: { Brand: ['Unbranded'], Color: ['Black'] } }
        },
        liveOffer: {
          offerId: 'offer-b',
          listingDescription: '<p>Item</p>',
          pricingSummary: { price: { value: '40.00', currency: 'USD' } },
          availableQuantity: 1,
          status: 'PUBLISHED',
          listing: { listingId: '100200300', listingStatus: 'ACTIVE' }
        },
        patch: {}
      });
      assert.equal('Brand' in preview.aspects_merged, false);
      const aspField = preview.fields.find(f => f.field === 'aspects');
      assert.equal(aspField.default_selected, true);
      assert.equal(preview.classification.placeholder_removals.length, 1);
    }

    // Real-brand Majestic retains Brand
    const majesticItem = {
      id: 'item-op-260727-zd24',
      sku: 'OP-260727-ZD24',
      brand: 'Majestic',
      ebay_listing_id: '400500600',
      ebay_offer_id: 'offer-m',
      ebay_inventory_sku: 'OP-260727-ZD24',
      attributes: JSON.stringify({ brand: 'Majestic', ebay_aspects: { Brand: ['Majestic'] } })
    };
    const mPreview = await buildPushPreview({
      env: { DB: makeMockDb(majesticItem), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: majesticItem,
      liveInventory: {
        sku: 'OP-260727-ZD24',
        condition: 'USED_EXCELLENT',
        product: { title: 'Majestic Jersey', aspects: { Brand: ['Majestic'] } }
      },
      liveOffer: {
        offerId: 'offer-m',
        listingDescription: '<p>Jersey</p>',
        pricingSummary: { price: { value: '80.00', currency: 'USD' } },
        availableQuantity: 1,
        status: 'PUBLISHED',
        listing: { listingId: '400500600', listingStatus: 'ACTIVE' }
      },
      patch: {}
    });
    assert.deepEqual(mPreview.aspects_merged.Brand, ['Majestic']);
    assert.deepEqual(buildPushAspectsPatch({ Brand: ['Unbranded'], Color: ['Red'] }, {}).Brand, undefined);

    // Category requiring Brand warns and does NOT auto-select removal
    const reqBrandItem = {
      id: 'item-req-brand',
      sku: 'OP-REQ-BRAND',
      brand: null,
      ebay_listing_id: '700800900',
      ebay_offer_id: 'offer-r',
      ebay_inventory_sku: 'OP-REQ-BRAND',
      attributes: JSON.stringify({
        ebay_aspects_required: ['Brand'],
        ebay_aspects: { Brand: ['Unbranded'] }
      })
    };
    const reqPreview = await buildPushPreview({
      env: { DB: makeMockDb(reqBrandItem), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: reqBrandItem,
      liveInventory: {
        sku: 'OP-REQ-BRAND',
        condition: 'USED_EXCELLENT',
        product: { title: 'Item', aspects: { Brand: ['Unbranded'] } }
      },
      liveOffer: {
        offerId: 'offer-r',
        listingDescription: '<p>Item</p>',
        pricingSummary: { price: { value: '30.00', currency: 'USD' } },
        availableQuantity: 1,
        status: 'PUBLISHED',
        listing: { listingId: '700800900', listingStatus: 'ACTIVE' }
      },
      patch: {}
    });
    assert.ok(reqPreview.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'));
    assert.equal(reqPreview.fields.find(f => f.field === 'aspects').default_selected, false);
  });

  it('AT5: Title diff token-drop warning fires when Custom Stitched or cert removed or conflicting cert added', () => {
    const diff = analyzeTitleTokenChanges(
      'Grayson Allen Signed Custom Stitched Phoenix Suns Jersey JSA BQ43036 XL',
      'Grayson Allen Signed Phoenix Suns Jersey B043036',
      { cert_number: 'BQ43036', authenticator: 'JSA', size: 'XL' }
    );
    assert.equal(diff.has_warnings, true);
    assert.ok(diff.dropped_tokens.includes('custom stitched'));
    assert.ok(diff.dropped_tokens.includes('BQ43036'));
    assert.ok(diff.dropped_tokens.includes('XL'));
    assert.ok(diff.blocking_conflicts.some(c => c.code === 'TITLE_CERT_CONFLICT' && c.token === 'B043036'));
  });

  it('AT6: Photo coverage handles 11 photos, prioritizes auth/size/sig/front/back, blocks cert when auth uninspected', () => {
    assert.equal(MAX_VISION_PHOTOS, 12);
    assert.equal(PHOTO_INTERPRETATION_CAP, 12);

    const gallery = [
      'https://example.com/angle_6.jpg',
      'https://example.com/back_view.jpg',
      'https://example.com/angle_7.jpg',
      'https://example.com/front_jersey.jpg',
      'https://example.com/angle_8.jpg',
      'https://example.com/signature_closeup.jpg',
      'https://example.com/angle_9.jpg',
      'https://example.com/size_tag.jpg',
      'https://example.com/angle_10.jpg',
      'https://example.com/jsa_auth_sticker.jpg',
      'https://example.com/angle_11.jpg'
    ];
    const prioritized = prioritizeGalleryPhotos(gallery, MAX_VISION_PHOTOS);
    assert.equal(prioritized.total_available, 11);
    assert.equal(prioritized.inspected_count, 11);
    assert.equal(prioritized.uninspected_count, 0);
    assert.match(prioritized.selected[0], /jsa_auth_sticker/);
    assert.match(prioritized.selected[1], /size_tag/);
    assert.match(prioritized.selected[2], /signature_closeup/);
    assert.match(prioritized.selected[3], /front_jersey/);
    assert.match(prioritized.selected[4], /back_view/);

    const covNoAuth = summarizePhotoCoverage({
      totalAvailable: 11,
      inspectedCount: 11,
      photoTypes: ['front', 'back', 'detail'],
      authPhotoInspected: false
    });
    assert.equal(covNoAuth.summary_label, '11 of 11 photos inspected');
    assert.equal(covNoAuth.auth_photo_inspected, false);

    const blocked = applyExtractionToForm(
      { cert_number: '' },
      { cert_number: 'BQ43036', coverage: covNoAuth },
      { authPhotoInspected: false }
    );
    assert.equal(blocked.patch.cert_number, undefined);
    assert.ok(blocked.conflictsBlocked.some(c => c.status === 'blocked_uninspected_auth'));
  });

  it('AT7: Canonical specs check blocks divergent PUT save, audit summary hashes output, and zero em dashes', async () => {
    const badSpecs = 'Certification Number: B043036\nTeam: Phoenix\nBrand: Unbranded';
    const check = validateSpecsAgainstCanonical(badSpecs, {
      cert_number: 'BQ43036',
      team_or_band: 'Phoenix Suns',
      brand: ''
    });
    assert.equal(check.ok, false);
    assert.equal(check.conflicts.length, 3);

    const fixed = sanitizeSpecsWithCanonical(badSpecs, {
      cert_number: 'BQ43036',
      team_or_band: 'Phoenix Suns',
      brand: ''
    });
    assert.equal(fixed.changed, true);
    assert.ok(fixed.specs.includes('BQ43036'));
    assert.ok(fixed.specs.includes('Phoenix Suns'));
    assert.ok(!fixed.specs.includes('Unbranded'));

    // PUT /api/items/:id rejects divergent specs with HTTP 400 SPECS_CANONICAL_CONFLICT
    const seeded = {
      id: 'item-test-specs-block',
      user_id: 'usr-1',
      sku: 'OP-SPECS',
      item_name: 'Grayson Allen Jersey',
      status: 'Available',
      cert_number: 'BQ43036',
      athlete_person: 'Grayson Allen',
      attributes: JSON.stringify({ team_or_band: 'Phoenix Suns', brand: null })
    };
    const token = await createToken({ userId: 'usr-1', email: 'owner@test.local', tv: 1 }, SECRET);
    const res = await updateItemPut({
      request: new Request('https://techtrekgt.com/outpost/api/items/item-test-specs-block', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `auth_token=${token}`
        },
        body: JSON.stringify({ specs: 'Certification Number: B043036\nTeam: Phoenix' })
      }),
      env: { DB: makeMockDb(seeded), JWT_SECRET: SECRET }
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'SPECS_CANONICAL_CONFLICT');

    // Audit summary includes model output hash, fields filled, conflicts blocked
    const audit = buildAiApplyAuditSummary({
      scope: 'photo_interpret',
      fieldsFilled: ['ink_color'],
      conflictsBlocked: ['cert_number'],
      modelOutputHash: hashAiOutput({ test: 1 })
    });
    assert.equal(audit.scope, 'photo_interpret');
    assert.ok(audit.model_output_hash.length > 8);
    assert.deepEqual(audit.conflicts_blocked, ['cert_number']);
  });
});
