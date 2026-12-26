import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveEffectiveItemBrand,
  isBrandRequiredByCategory,
  stripPlaceholderBrandFromAspects,
  resolveOutpostComparableAspects
} from '../functions/utils/ebayAspects.js';
import {
  buildPushPreview,
  buildOutpostComparableState,
  resolveCanonicalPushPatch,
  normalizePatchForHash,
  executePushWrite
} from '../functions/utils/syncPreview.js';
import { sha256Hex } from '../functions/utils/syncModel.js';
import { validateAspectSemantics } from '../src/utils/aiGuardrails.js';
import { cleanBrandValue } from '../src/utils/ebayTemplate.js';
import { isPlaceholderBrandValue } from '../functions/utils/syncSnapshot.js';

const SECRET = 'test-secret-acuna-brand-contract-1234567890';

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

function makeAcunaItem(attrOverrides = {}, itemOverrides = {}) {
  const baseAttrs = {
    cert_verified: true,
    brand: 'Majestic',
    team_or_band: 'Atlanta Braves',
    inscription: 'El Abusador',
    size: 'L',
    is_wearable: true,
    is_custom_jersey: true,
    is_pickguard_guitar: false,
    category_id: '27264',
    ebay_title: 'Ronald Acuna Jr. Signed Braves Custom Stitched Jersey L "El Abusador" JSA',
    ebay_description: [
      '<div>',
      '  <ul>',
      '    <li><strong>Signer / Subject:</strong> Ronald Acuna Jr.</li>',
      '    <li><strong>Brand:</strong> Unbranded</li>',
      '    <li><strong>Item Type:</strong> Jersey</li>',
      '  </ul>',
      '</div>'
    ].join('\n'),
    ebay_aspects: {
      Brand: ['Unbranded'],
      Type: ['Jersey'],
      Sport: ['MLB'],
      'Certification Number': ['AB71381'],
      MPN: ['OP-260727-ZD24'],
      'Player/Athlete': ['Ronald Acuna Jr.'],
      'Professional Grader': ['JSA']
    },
    ebay_aspects_required: null,
    ...attrOverrides
  };
  return {
    id: 'item-5af0db37-0739-4d40-b83c-e1a12a92561e',
    user_id: 'usr-1',
    sku: 'OP-260727-ZD24',
    item_name: 'Ronald Acuna Jr. Signed "El Abusador" Braves',
    status: 'Listed',
    listing_status: 'Active',
    athlete_person: 'Ronald Acuna Jr.',
    authenticator: 'JSA',
    cert_number: 'AB71381',
    current_list_price: 225,
    quantity: 1,
    ebay_listing_id: '336796769215',
    ebay_offer_id: '426197060011',
    ebay_inventory_sku: 'OP-260727-ZD24',
    attributes: JSON.stringify(baseAttrs),
    ...itemOverrides
  };
}

function makeAcunaLiveInventory(aspectOverrides = null) {
  const aspects = aspectOverrides !== null
    ? aspectOverrides
    : {
        Brand: ['Unbranded'],
        Type: ['Jersey'],
        Sport: ['MLB'],
        'Certification Number': ['AB71381'],
        MPN: ['OP-260727-ZD24'],
        'Player/Athlete': ['Ronald Acuna Jr.'],
        'Professional Grader': ['JSA']
      };
  return {
    sku: 'OP-260727-ZD24',
    condition: 'NEW',
    product: {
      title: 'Ronald Acuna Jr. Signed Braves Custom Stitched Jersey L "El Abusador" JSA',
      description: [
        '<div>',
        '  <ul>',
        '    <li><strong>Signer / Subject:</strong> Ronald Acuna Jr.</li>',
        '    <li><strong>Brand:</strong> Unbranded</li>',
        '    <li><strong>Item Type:</strong> Jersey</li>',
        '  </ul>',
        '</div>'
      ].join('\n'),
      aspects
    },
    availability: { shipToLocationAvailability: { quantity: 1 } }
  };
}

function makeAcunaLiveOffer() {
  return {
    offerId: '426197060011',
    sku: 'OP-260727-ZD24',
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    categoryId: '27264',
    availableQuantity: 1,
    pricingSummary: { price: { value: '225.00', currency: 'USD' } },
    listingDescription: [
      '<div>',
      '  <ul>',
      '    <li><strong>Signer / Subject:</strong> Ronald Acuna Jr.</li>',
      '    <li><strong>Brand:</strong> Unbranded</li>',
      '    <li><strong>Item Type:</strong> Jersey</li>',
      '  </ul>',
      '</div>'
    ].join('\n'),
    listing: { listingId: '336796769215', listingStatus: 'ACTIVE', soldQuantity: 0 }
  };
}

describe('OP-260727-ZD24 (Acuna) Brand placeholder contract regressions', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('recognizes extended placeholders and suppresses brand for custom jerseys / pickguard guitars', () => {
    for (const placeholder of ['Unbranded', 'Does Not Apply', 'does not apply', 'N/A', 'Not Applicable', 'Unknown', 'No Brand', 'None']) {
      assert.equal(cleanBrandValue(placeholder), '', `cleanBrandValue should clear ${placeholder}`);
      assert.equal(isPlaceholderBrandValue(placeholder), true, `isPlaceholderBrandValue should flag ${placeholder}`);
    }
    assert.equal(cleanBrandValue('Majestic'), 'Majestic');

    assert.equal(resolveEffectiveItemBrand({}, { brand: 'Majestic', is_custom_jersey: true }), '');
    assert.equal(resolveEffectiveItemBrand({}, { brand: 'Fender', is_pickguard_guitar: true }), '');
    assert.equal(resolveEffectiveItemBrand({}, { brand: 'Majestic', is_custom_jersey: false }), 'Majestic');

    assert.equal(isBrandRequiredByCategory({}, { ebay_aspects_required: ['Brand', 'Team'] }), true);
    assert.equal(isBrandRequiredByCategory({}, { ebay_aspects_required: ['Object Type'] }), false);
    assert.equal(isBrandRequiredByCategory({}, { ebay_aspects_required: null }), false);

    const stripped = stripPlaceholderBrandFromAspects({
      Brand: ['Does Not Apply'],
      Type: ['Jersey']
    });
    assert.deepEqual(stripped.removedKeys, ['Brand']);
    assert.deepEqual(stripped.aspects, { Type: ['Jersey'] });
  });

  it('(a) optional-Brand/unknown category strips explicit stored Brand: Unbranded and flags placeholder_removals', async () => {
    const item = makeAcunaItem();
    const attrs = JSON.parse(item.attributes);

    // Comparable Outpost aspects and semantic validator must never retain Brand: Unbranded
    const comparable = resolveOutpostComparableAspects(item, attrs);
    assert.equal('Brand' in comparable, false);
    assert.equal(comparable.Type[0], 'Jersey');

    const sem = validateAspectSemantics({ Brand: ['Unbranded'], Type: ['Jersey'] }, item, attrs);
    assert.equal('Brand' in sem.sanitizedAspects, false);
    assert.deepEqual(sem.placeholderBrands, ['Brand']);

    // Case 1: Live eBay AND stored ebay_aspects both have Brand: Unbranded
    const previewBoth = await buildPushPreview({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item,
      liveInventory: makeAcunaLiveInventory(),
      liveOffer: makeAcunaLiveOffer(),
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal('Brand' in previewBoth.aspects_merged, false);
    assert.equal(previewBoth.classification.placeholder_removals.some(p => p.field === 'aspects' && p.aspect === 'Brand'), true);
    assert.equal(previewBoth.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), false);
    assert.equal(previewBoth.warnings.some(w => w.code === 'PLACEHOLDER_BRAND_ASPECT_REMOVAL'), true);
    const aspectsField = previewBoth.fields.find(f => f.field === 'aspects');
    assert.equal(aspectsField.changed, true);
    assert.equal(aspectsField.default_selected, true);
    assert.equal('Brand' in aspectsField.proposed_value, false);
    assert.equal(Boolean(previewBoth.proposed_patch?.aspects?.Brand), false);
    const descField = previewBoth.fields.find(f => f.field === 'description');
    assert.equal(descField.changed, true);
    assert.equal(descField.proposed_value.includes('Unbranded'), false);

    // Case 2: Live eBay omits Brand, only explicit stored ebay_aspects has Brand: Unbranded
    const previewStoredOnly = await buildPushPreview({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item,
      liveInventory: makeAcunaLiveInventory({
        Type: ['Jersey'],
        Sport: ['MLB'],
        'Certification Number': ['AB71381'],
        MPN: ['OP-260727-ZD24'],
        'Player/Athlete': ['Ronald Acuna Jr.'],
        'Professional Grader': ['JSA']
      }),
      liveOffer: makeAcunaLiveOffer(),
      patch: { aspects: { Brand: ['Unbranded'], Type: ['Jersey'] } },
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal('Brand' in previewStoredOnly.aspects_merged, false);
    assert.equal(previewStoredOnly.classification.placeholder_removals.some(p => p.field === 'aspects' && p.aspect === 'Brand'), true);
    assert.equal(Boolean(previewStoredOnly.proposed_patch?.aspects?.Brand), false);

    // Case 3: Does Not Apply / N/A placeholder values in explicit patch are stripped identically
    const previewDna = await buildPushPreview({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item: makeAcunaItem({ ebay_aspects: { Brand: ['Does Not Apply'], Type: ['Jersey'] } }),
      liveInventory: makeAcunaLiveInventory({ Brand: ['N/A'], Type: ['Jersey'] }),
      liveOffer: makeAcunaLiveOffer(),
      patch: { aspects: { Brand: ['Does Not Apply'], Type: ['Jersey'] } },
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal('Brand' in previewDna.aspects_merged, false);
    assert.equal(previewDna.classification.placeholder_removals.some(p => p.field === 'aspects' && p.aspect === 'Brand'), true);
  });

  it('(b) required-Brand category emits BRAND_REQUIRED_BY_CATEGORY and forces aspects default_selected = false', async () => {
    // Subcase 1: Acuna shape with Brand required, live + stored both have Brand: Unbranded
    const reqItem = makeAcunaItem({ ebay_aspects_required: ['Brand'] });
    const reqPreviewLive = await buildPushPreview({
      env: { DB: makeMockDb(reqItem), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item: reqItem,
      liveInventory: makeAcunaLiveInventory(),
      liveOffer: makeAcunaLiveOffer(),
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal(reqPreviewLive.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), true);
    assert.equal(reqPreviewLive.classification.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), true);
    assert.equal(reqPreviewLive.fields.find(f => f.field === 'aspects').default_selected, false);
    assert.equal(Boolean(reqPreviewLive.proposed_patch?.aspects?.Brand), false);

    // Subcase 2: Brand required, live omits Brand, explicit stored ebay_aspects has Brand: Unbranded
    const reqPreviewStoredOnly = await buildPushPreview({
      env: { DB: makeMockDb(reqItem), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item: reqItem,
      liveInventory: makeAcunaLiveInventory({ Type: ['Jersey'], Sport: ['MLB'] }),
      liveOffer: makeAcunaLiveOffer(),
      patch: { aspects: { Brand: ['Unbranded'], Type: ['Jersey'] } },
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal('Brand' in reqPreviewStoredOnly.aspects_merged, false);
    assert.equal(reqPreviewStoredOnly.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), true);
    assert.equal(reqPreviewStoredOnly.classification.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), true);
    assert.equal(reqPreviewStoredOnly.fields.find(f => f.field === 'aspects').default_selected, false);

    // Subcase 3: Brand required, brand is empty/missing on both live and stored
    const reqMissingItem = makeAcunaItem({
      brand: null,
      ebay_aspects_required: ['Brand'],
      ebay_aspects: { Type: ['Jersey'] }
    });
    const reqPreviewEmpty = await buildPushPreview({
      env: { DB: makeMockDb(reqMissingItem), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item: reqMissingItem,
      liveInventory: makeAcunaLiveInventory({ Type: ['Jersey'] }),
      liveOffer: makeAcunaLiveOffer(),
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal(reqPreviewEmpty.warnings.some(w => w.code === 'BRAND_REQUIRED_BY_CATEGORY'), true);
    assert.equal(reqPreviewEmpty.fields.find(f => f.field === 'aspects').default_selected, false);
  });

  it('resolveCanonicalPushPatch keeps payload_hash identical whether caller sends raw or stripped placeholder Brand', async () => {
    const item = makeAcunaItem();
    const outpostState = buildOutpostComparableState(item, JSON.parse(item.attributes));
    const rawPatch = resolveCanonicalPushPatch({
      selectedFields: ['aspects'],
      explicitPatch: { aspects: { Brand: ['Unbranded'], Type: ['Jersey'] } },
      outpostState
    });
    const strippedPatch = resolveCanonicalPushPatch({
      selectedFields: ['aspects'],
      explicitPatch: { aspects: { Type: ['Jersey'] } },
      outpostState
    });
    assert.deepEqual(rawPatch, { aspects: { Type: ['Jersey'] } });
    assert.deepEqual(rawPatch, strippedPatch);

    const h1 = await sha256Hex({ direction: 'push', item_id: item.id, patch: normalizePatchForHash(rawPatch) });
    const h2 = await sha256Hex({ direction: 'push', item_id: item.id, patch: normalizePatchForHash(strippedPatch) });
    assert.equal(h1, h2);
  });

  it('executePushWrite strips placeholder Brand on Acuna even though attributes.brand is Majestic', async () => {
    const item = makeAcunaItem();
    const liveInventory = makeAcunaLiveInventory();
    const liveOffer = makeAcunaLiveOffer();
    let writtenAspects = null;

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'PUT' && u.includes('/sell/inventory/v1/inventory_item/')) {
        const body = JSON.parse(init.body || '{}');
        writtenAspects = body.product?.aspects || null;
        return new Response(null, { status: 204 });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/inventory_item/')) {
        return new Response(JSON.stringify({
          ...liveInventory,
          product: { ...liveInventory.product, aspects: writtenAspects || liveInventory.product.aspects }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [liveOffer] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const preview = await buildPushPreview({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item,
      liveInventory,
      liveOffer,
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });

    const res = await executePushWrite({
      env: { DB: makeMockDb(item), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'muse',
      item,
      accessToken: 'tok-test',
      liveInventory,
      liveOffer,
      ebayListingId: item.ebay_listing_id,
      ebayOfferId: item.ebay_offer_id,
      ebayInventorySku: item.ebay_inventory_sku,
      selectedFields: ['aspects'],
      patch: preview.proposed_patch || {},
      previewToken: preview.preview_token,
      payloadHash: preview.payload_hash,
      forceSkipTokenVerify: true
    });

    assert.equal(res.ok, true);
    assert.ok(writtenAspects);
    assert.equal('Brand' in writtenAspects, false);
    assert.deepEqual(writtenAspects.Type, ['Jersey']);
  });
});
