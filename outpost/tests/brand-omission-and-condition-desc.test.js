import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanBrandValue, generateEbayListingHtml } from '../src/utils/ebayTemplate.js';
import { buildPlatformPayload } from '../src/utils/platformListingRules.js';
import { generateEbayCopy, generateWhatnotCopy, generateMercariCopy, generateSocialCopy } from '../src/utils/listingCopyGenerator.js';
import { resolveAspectValueFromItem } from '../src/utils/ebayAspectsForm.js';
import { resolveOutpostComparableAspects } from '../functions/utils/ebayAspects.js';
import { mapOutpostItemToTaxonomyAspects } from '../src/utils/ebayEnrichment.js';
import {
  SNAPSHOT_FIELDS,
  PUSHABLE_SNAPSHOT_FIELDS,
  PUSH_SUPPORTED_SNAPSHOT_FIELDS,
  compareThreeWay,
  computeConditionDescriptionSyncStatus,
  buildSideSnapshot
} from '../functions/utils/syncSnapshot.js';
import {
  buildOutpostComparableState,
  buildEbayComparableState,
  buildPushPreview,
  buildPullPreview
} from '../functions/utils/syncPreview.js';
import { FIELD_LABELS, getFieldLabel } from '../functions/utils/syncModel.js';
import { buildOutpostFieldUpdateStatements } from '../functions/api/ebay/sync-apply.js';

function createMockDb() {
  const executed = [];
  return {
    executed,
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async all() {
          return { results: [] };
        },
        async first() {
          return null;
        },
        async run() {
          executed.push({ sql, binds: this.binds });
          return { meta: { changes: 1 } };
        }
      };
    }
  };
}

describe('Brand placeholder omission across all surfaces', () => {
  const placeholders = [null, undefined, '', '   ', 'Unbranded', 'unbranded', '  UNKNOWN  ', 'N/A', 'na', 'None', 'No Brand'];

  it('cleanBrandValue strips all placeholder variants and preserves real brands', () => {
    for (const bad of placeholders) {
      assert.equal(cleanBrandValue(bad), '', `expected empty for ${JSON.stringify(bad)}`);
    }
    assert.equal(cleanBrandValue('Riddell'), 'Riddell');
    assert.equal(cleanBrandValue('  Rawlings  '), 'Rawlings');
  });

  it('omits Brand row from eBay HTML, plain text, item_specifics, and channel payloads when brand is null or placeholder', () => {
    for (const brand of [null, '', 'Unbranded', 'Unknown', 'N/A']) {
      const item = {
        id: 'item-brand-test',
        item_name: 'Signed Photo Memorabilia',
        brand,
        athlete_person: 'John Doe',
        authenticator: 'JSA',
        item_condition: 'Excellent',
        condition_notes: 'Excellent condition hand-signed memorabilia piece featuring a clean autograph',
        current_list_price: 33.82
      };

      const html = generateEbayListingHtml(item);
      assert.ok(!/Brand:/i.test(html), `HTML should omit Brand row for ${JSON.stringify(brand)}`);
      assert.ok(!/Unbranded/i.test(html), `HTML should not emit Unbranded for ${JSON.stringify(brand)}`);

      const ebayBuilt = buildPlatformPayload('ebay', item, { brand });
      assert.equal('Brand' in ebayBuilt.payload.item_specifics, false);
      assert.ok(!/Brand:\s*Unbranded/i.test(ebayBuilt.payload.insert_html));

      const copy = generateEbayCopy(item, { brand });
      assert.ok(!/^BRAND:/im.test(copy.textBody));
      assert.ok(!/Brand:\s*Unbranded/i.test(copy.htmlBody));

      const whatnot = generateWhatnotCopy(item, { brand });
      assert.ok(!/Brand:/i.test(whatnot.notes));

      const mercari = generateMercariCopy(item, { brand });
      assert.ok(!/Brand:/i.test(mercari.description));

      const social = generateSocialCopy(item, { brand });
      assert.ok(!/Brand:/i.test(social.caption));

      const mercariPayload = buildPlatformPayload('mercari', item, { brand }).payload;
      assert.equal('brand' in mercariPayload, false);

      const reverbPayload = buildPlatformPayload('reverb', item, { brand }).payload;
      assert.equal('brand' in reverbPayload, false);
    }
  });

  it('omits Brand placeholder from custom jerseys and aspect/enrichment helpers', () => {
    const jersey = {
      is_custom_jersey: true,
      brand: null,
      item_name: 'Custom Stitched Football Jersey Signed'
    };
    const html = generateEbayListingHtml(jersey);
    assert.ok(!/Brand:\s*Unbranded/i.test(html));
    assert.equal(resolveAspectValueFromItem('Brand', { isCustomJersey: true, brand: 'Unbranded' }), '');
    assert.equal('Brand' in resolveOutpostComparableAspects(jersey, { is_custom_jersey: true }), false);
    const taxonomy = mapOutpostItemToTaxonomyAspects([{ name: 'Brand' }], [], { isCustomJersey: true, brand: '' });
    assert.equal(taxonomy.mappedRequired[0].mappedValue, '');
    assert.equal(taxonomy.mappedRequired[0].isSatisfied, false);
  });

  it('renders and pushes real Brand values as before', () => {
    const item = {
      id: 'item-real-brand',
      item_name: 'Riddell Mini Helmet',
      brand: 'Riddell',
      item_condition: 'Excellent',
      current_list_price: 49.99
    };
    const html = generateEbayListingHtml(item);
    assert.ok(html.includes('Brand:</strong> Riddell'));
    const ebayBuilt = buildPlatformPayload('ebay', item, { brand: 'Riddell' });
    assert.equal(ebayBuilt.payload.item_specifics.Brand, 'Riddell');
    const copy = generateEbayCopy(item, { brand: 'Riddell' });
    assert.ok(copy.textBody.includes('BRAND: Riddell'));
    assert.equal(resolveAspectValueFromItem('Brand', { brand: 'Riddell' }), 'Riddell');
  });
});

describe('Condition Description first-class sync field', () => {
  const env = { DB: createMockDb(), JWT_SECRET: 'test-secret-key-for-cond-desc-sync-12345' };

  it('is registered in syncModel and syncSnapshot field sets', () => {
    assert.equal(FIELD_LABELS.condition_description, 'Condition Description');
    assert.equal(getFieldLabel('condition_description'), 'Condition Description');
    assert.ok(SNAPSHOT_FIELDS.includes('condition_description'));
    assert.ok(PUSHABLE_SNAPSHOT_FIELDS.has('condition_description'));
    assert.ok(PUSH_SUPPORTED_SNAPSHOT_FIELDS.has('condition_description'));
  });

  it('uses condition_notes falling back to condition_subheader and never internal notes', () => {
    const state1 = buildOutpostComparableState(
      { condition_notes: 'Buyer visible condition', notes: 'PRIVATE LOT #123' },
      { condition_subheader: 'Fallback subheader' }
    );
    assert.equal(state1.condition_description, 'Buyer visible condition');

    const state2 = buildOutpostComparableState(
      { condition_notes: '', notes: 'PRIVATE LOT #123' },
      { condition_subheader: 'Fallback subheader' }
    );
    assert.equal(state2.condition_description, 'Fallback subheader');

    const state3 = buildOutpostComparableState(
      { condition_notes: null, notes: 'PRIVATE LOT #123' },
      {}
    );
    assert.equal(state3.condition_description, '');
  });

  it('shows Condition Description as changed and default-selected on push preview when eBay is blank', async () => {
    const item = {
      id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
      sku: 'OP-260727-RPX6',
      item_name: 'Signed Memorabilia',
      ebay_listing_id: '336816268836',
      ebay_offer_id: 'offer-1',
      ebay_inventory_sku: 'OP-260727-RPX6',
      item_condition: 'Excellent',
      condition_notes: 'Excellent condition hand-signed memorabilia piece featuring a clean autograph',
      current_list_price: 33.82,
      attributes: JSON.stringify({
        ebay_title: 'Signed Memorabilia',
        ebay_description: '<p>Test</p>'
      })
    };
    const liveInventory = {
      sku: 'OP-260727-RPX6',
      condition: 'USED_EXCELLENT',
      conditionDescription: '',
      product: { title: 'Signed Memorabilia', description: '<p>Test</p>', aspects: {} }
    };
    const liveOffer = {
      offerId: 'offer-1',
      listingDescription: '<p>Test</p>',
      pricingSummary: { price: { value: '33.82', currency: 'USD' } },
      availableQuantity: 1,
      status: 'PUBLISHED',
      listing: { listingId: '336816268836', listingStatus: 'ACTIVE' }
    };

    const preview = await buildPushPreview({
      env,
      userId: 'user-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: {}
    });

    const cdField = preview.fields.find(f => f.field === 'condition_description');
    assert.ok(cdField, 'condition_description should appear in push preview');
    assert.equal(cdField.label, 'Condition Description');
    assert.equal(cdField.changed, true);
    assert.equal(cdField.default_selected, true);
    assert.equal(cdField.proposed_value, item.condition_notes);
  });

  it('warns and caps Condition Description at 1000 characters on push preview', async () => {
    const overLimit = 'A'.repeat(1050);
    const item = {
      id: 'item-long-cd',
      sku: 'OP-LONG',
      item_name: 'Long Cond Item',
      ebay_listing_id: '111',
      ebay_inventory_sku: 'OP-LONG',
      condition_notes: overLimit,
      attributes: JSON.stringify({ ebay_title: 'Long Cond Item' })
    };
    const preview = await buildPushPreview({
      env,
      userId: 'user-1',
      actor: 'jon_ui',
      item,
      liveInventory: { sku: 'OP-LONG', condition: 'USED_EXCELLENT', conditionDescription: '', product: { title: 'Long Cond Item', aspects: {} } },
      liveOffer: { offerId: 'o-1', listingDescription: '', pricingSummary: { price: { value: '10.00', currency: 'USD' } }, listing: { listingId: '111', listingStatus: 'ACTIVE' } },
      patch: { condition_description: overLimit }
    });
    assert.ok(preview.warnings.some(w => w.code === 'CONDITION_DESCRIPTION_TRUNCATED'));
    const cdField = preview.fields.find(f => f.field === 'condition_description');
    assert.equal(cdField.proposed_value.length, 1000);
  });

  it('shows Condition Description on pull preview unselected by default and updates condition_notes only when selected', async () => {
    const item = {
      id: 'item-pull-cd',
      sku: 'OP-PULL',
      item_name: 'Pull Test',
      ebay_listing_id: '222',
      ebay_inventory_sku: 'OP-PULL',
      condition_notes: 'Old local note',
      attributes: JSON.stringify({ ebay_title: 'Pull Test' })
    };
    const preview = await buildPullPreview({
      env,
      userId: 'user-1',
      actor: 'jon_ui',
      item,
      liveInventory: { sku: 'OP-PULL', condition: 'USED_EXCELLENT', conditionDescription: 'New eBay condition note', product: { title: 'Pull Test', aspects: {} } },
      liveOffer: { offerId: 'o-2', pricingSummary: { price: { value: '20.00', currency: 'USD' } }, listing: { listingId: '222', listingStatus: 'ACTIVE' } }
    });
    const cdField = preview.fields.find(f => f.field === 'condition_description');
    assert.ok(cdField);
    assert.equal(cdField.changed, true);
    assert.equal(cdField.default_selected, false);
    assert.equal(cdField.ebay_value, 'New eBay condition note');

    const db = createMockDb();
    const stmts = buildOutpostFieldUpdateStatements(db, 'user-1', item, { ok: true, value: {} }, { condition_description: 'New eBay condition note' });
    assert.equal(stmts.length, 1);
    assert.ok(stmts[0].sql.includes('condition_notes = ?'));
    assert.equal(stmts[0].binds[0], 'New eBay condition note');
  });

  it('treats missing condition_description in old baselines as unknown (no drift), not push_available', async () => {
    const item = {
      id: 'item-old-base',
      ebay_listing_id: '333',
      ebay_inventory_sku: 'OP-OLD',
      condition_notes: 'Clean autograph'
    };
    const ebayState = buildEbayComparableState(
      { sku: 'OP-OLD', condition: 'USED_EXCELLENT', conditionDescription: '', product: { title: 'T', description: 'D', aspects: {} } },
      { listing: { listingId: '333', listingStatus: 'ACTIVE' }, pricingSummary: { price: { value: '10.00' } }, availableQuantity: 1 }
    );
    const outpostState = {
      title: 'T',
      description: 'D',
      condition_description: 'Clean autograph',
      condition: 'USED_EXCELLENT',
      listing_status: 'Active',
      aspects: {},
      current_list_price: 10,
      quantity: 1,
      image_urls: []
    };
    const oldSide = await buildSideSnapshot(outpostState);
    const oldSnap = { ...oldSide.snapshot };
    const oldHashes = { ...oldSide.fieldHashes };
    delete oldSnap.condition_description;
    delete oldHashes.condition_description;

    const cmp = await compareThreeWay(
      {
        ebay_listing_id: '333',
        ebay_inventory_sku: 'OP-OLD',
        outpost_snapshot_json: JSON.stringify(oldSnap),
        ebay_snapshot_json: JSON.stringify(oldSnap),
        outpost_field_hashes_json: JSON.stringify(oldHashes),
        ebay_field_hashes_json: JSON.stringify(oldHashes)
      },
      item,
      outpostState,
      ebayState
    );
    assert.equal(cmp.outcome, 'no_changes');
    const cd = cmp.fields.find(f => f.field === 'condition_description');
    assert.equal(cd.outcome, 'no_changes');
    assert.equal(cd.baseline_unknown, true);

    const status = computeConditionDescriptionSyncStatus(item, oldSnap, {});
    assert.equal(status.status, 'unknown');
  });
});
