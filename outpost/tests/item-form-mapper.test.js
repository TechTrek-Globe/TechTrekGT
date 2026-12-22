import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  EMPTY_FORM,
  buildFormFromItem,
  buildItemPayloadFromForm,
  isItemFormDirty,
  applyExtractionToForm
} from '../src/utils/itemFormMapper.js';
import { ITEM_TYPES } from '../functions/utils/itemTypeSchema.js';

describe('Checkpoint C: itemFormMapper & Dirty-Check Normalization', () => {
  test('isItemFormDirty treats null, undefined, and empty string identically', () => {
    const initial = { ...EMPTY_FORM, brand: null, notes: undefined, compatibility: '', image_urls: [] };
    const current = { ...EMPTY_FORM, brand: '', notes: '', compatibility: null, image_urls: [] };
    assert.equal(isItemFormDirty(current, initial), false);

    const modified = { ...current, brand: 'Riddell' };
    assert.equal(isItemFormDirty(modified, initial), true);

    const imgChanged = { ...current, image_urls: ['https://example.com/1.jpg'] };
    assert.equal(isItemFormDirty(imgChanged, initial), true);
  });

  test('buildItemPayloadFromForm sends explicit null when specs/features/compatibility are cleared', () => {
    const form = buildFormFromItem({
      item_name: 'UTV Windshield',
      category: 'Automotive',
      attributes: JSON.stringify({ compatibility: 'Polaris RZR: 2020-2023', specs: 'Color: Clear' })
    });
    assert.equal(form.compatibility, 'Polaris RZR: 2020-2023');

    const clearedForm = { ...form, compatibility: '', specs: '', features: '' };
    const payload = buildItemPayloadFromForm(clearedForm);
    assert.equal(payload.compatibility, null);
    assert.equal(payload.specs, null);
    assert.equal(payload.features, null);
  });

  test('applyExtractionToForm fills blank fields without polluting private notes and derives cert_verification_url', () => {
    const form = {
      ...EMPTY_FORM,
      item_name: 'Existing Custom Title',
      notes: 'Private framer quote $85'
    };
    const extracted = {
      title: 'AI Suggested Title',
      category: 'Jersey',
      item_color: 'Navy',
      ink_color: 'Silver Paint Pen',
      signature_location: 'Number',
      authenticator: 'JSA',
      auth_type: 'Witnessed',
      cert_number: 'WA778899',
      jersey_style: 'Custom Stitched',
      description: 'Buyer-facing description that must not overwrite internal notes'
    };

    const { patch, appliedKeys } = applyExtractionToForm(form, extracted, { overwrite: false });
    assert.equal(patch.item_name, undefined, 'existing title preserved when overwrite=false');
    assert.equal(patch.notes, undefined, 'private notes never polluted by extracted.description');
    assert.equal(patch.category, 'Jersey');
    assert.equal(patch.item_type, ITEM_TYPES.AUTOGRAPHED_APPAREL);
    assert.equal(patch.color, 'Navy');
    assert.equal(patch.ink_color, 'Silver Paint Pen');
    assert.equal(patch.signature_location, 'Number');
    assert.equal(patch.authenticator, 'JSA');
    assert.equal(patch.auth_type, 'Witnessed');
    assert.equal(patch.cert_number, 'WA778899');
    assert.ok(patch.cert_verification_url.includes('WA778899'));
    assert.equal(patch.is_custom_jersey, true);
    assert.ok(appliedKeys.includes('color'));
    assert.ok(appliedKeys.includes('cert_verification_url'));

    const overwriteRes = applyExtractionToForm(form, extracted, { overwrite: true });
    assert.equal(overwriteRes.patch.item_name, 'AI Suggested Title');
    assert.equal(overwriteRes.patch.notes, undefined, 'private notes still never overwritten');
  });

  test('buildFormFromItem respects explicit is_vinescout=false even when legacy attributes had false', () => {
    const form = buildFormFromItem({
      item_name: 'Signed Chicago Bears Mini Helmet',
      category: 'Mini Helmet',
      is_vinescout: 0,
      attributes: JSON.stringify({ is_vinescout: false, asin: null })
    });
    assert.equal(form.is_vinescout, false);
    const payload = buildItemPayloadFromForm(form);
    assert.equal(payload.is_vinescout, false);
    assert.equal(payload.attributes, undefined, 'payload must not leak raw existing attributes containing source');
  });
});

describe('Live listing status hydration', () => {
  test('resolveDisplayedListingStatus overrides a stale Draft with live evidence', async () => {
    const { resolveDisplayedListingStatus } = await import('../src/utils/ebayEnrichment.js');
    assert.equal(resolveDisplayedListingStatus({ listing_status: 'Draft', ebay_listing_id: '160987654321' }), 'Active');
    assert.equal(resolveDisplayedListingStatus({ listing_status: 'Draft', status: 'Listed' }), 'Active');
    assert.equal(resolveDisplayedListingStatus({ listing_status: 'Draft', status: 'Available' }), 'Draft');
    assert.equal(resolveDisplayedListingStatus({ listing_status: '', status: 'Available' }), 'Draft');
    assert.equal(resolveDisplayedListingStatus({ listing_status: 'Sold', ebay_listing_id: '160987654321' }), 'Sold');
    assert.equal(resolveDisplayedListingStatus({ listing_status: 'Unsold' }), 'Unsold');
    assert.equal(resolveDisplayedListingStatus({ status: 'Available', effective_listing_status: 'Active' }), 'Active');
    assert.equal(resolveDisplayedListingStatus({}), 'Draft');
  });

  test('buildFormFromItem hydrates Active for already-live rows stored at Draft', () => {
    const form = buildFormFromItem({
      item_name: 'Ronald Acuna Jr. Signed Card',
      category: 'Sports Cards',
      status: 'Listed',
      listing_status: 'Draft',
      ebay_listing_id: '160987654321',
      attributes: '{}'
    });
    assert.equal(form.listing_status, 'Active');

    const liveByUrl = buildFormFromItem({
      item_name: 'Simpsons Signed Poster',
      category: 'Poster',
      status: 'Available',
      listing_status: 'Draft',
      attributes: JSON.stringify({}),
      ebay_url: 'https://www.ebay.com/itm/110999888777'
    });
    assert.equal(liveByUrl.listing_status, 'Active');

    const sold = buildFormFromItem({
      item_name: 'Sold Item',
      status: 'Sold',
      listing_status: 'Sold',
      attributes: '{}'
    });
    assert.equal(sold.listing_status, 'Sold');

    const draft = buildFormFromItem({
      item_name: 'Not Yet Listed',
      status: 'Available',
      listing_status: 'Draft',
      attributes: '{}'
    });
    assert.equal(draft.listing_status, 'Draft');
  });
});
