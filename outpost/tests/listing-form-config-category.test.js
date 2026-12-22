import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveCategoryVisibility,
  resolveListingFormConfig
} from '../src/utils/listingFormConfig.js';

describe('Category-driven visibility and data preservation', () => {
  it('derives category visibility flags from an eBay category path', () => {
    assert.deepEqual(deriveCategoryVisibility(''), {
      isTradingCardCategory: false,
      isMemorabiliaCategory: false,
      isRetailCategory: false
    });
    const cards = deriveCategoryVisibility('Sports Mem, Cards & Fan Shop > Sports Trading Cards > Trading Card Singles');
    assert.equal(cards.isTradingCardCategory, true);
    assert.equal(cards.isMemorabiliaCategory, false);
    const memorabilia = deriveCategoryVisibility('Sports Mem, Cards & Fan Shop > Autographs > Original Autographed Items');
    assert.equal(memorabilia.isMemorabiliaCategory, true);
    assert.equal(memorabilia.isTradingCardCategory, false);
    assert.equal(deriveCategoryVisibility('Everything Else > Cameras & Photo').isRetailCategory, true);
  });

  it('trading card categories hide the memorabilia section when no data exists', () => {
    const config = resolveListingFormConfig({
      itemType: 'general_resale_merchandise',
      category: 'Sports Cards',
      title: '2023 Prizm Card',
      categoryPath: 'Sports Mem, Cards & Fan Shop > Sports Trading Cards > Trading Card Singles'
    });
    assert.equal(config.showMemorabiliaSection, false);
    assert.equal(config.showInscriptionField, false);
  });

  it('memorabilia categories show the memorabilia section', () => {
    const config = resolveListingFormConfig({
      itemType: 'general_resale_merchandise',
      category: 'Autograph',
      title: 'Signed Helmet',
      categoryPath: 'Sports Mem, Cards & Fan Shop > Autographs > Original Autographed Items'
    });
    assert.equal(config.showMemorabiliaSection, true);
  });

  it('keeps a populated size field visible on non-wearable profiles (Marcus Smart Size XL on 27269)', () => {
    const base = {
      itemType: 'general_resale_merchandise',
      category: 'Golf',
      productType: 'Golf Clubs',
      title: 'Marcus Smart Signed Golf Ball',
      categoryId: '27269',
      categoryPath: 'Sporting Goods > Golf > Golf Clubs'
    };
    const withoutSize = resolveListingFormConfig(base);
    assert.equal(withoutSize.showSizeField, false);

    const withSize = resolveListingFormConfig({ ...base, fieldValues: { size: 'XL' } });
    assert.equal(withSize.showSizeField, true, 'A populated size must stay a real visible input');
  });

  it('keeps memorabilia fields visible when they already hold data', () => {
    const config = resolveListingFormConfig({
      itemType: 'general_resale_merchandise',
      category: 'Sports Cards',
      productType: 'Trading Card',
      title: '2023 Prizm Card',
      categoryId: '261328',
      categoryPath: 'Sports Mem, Cards & Fan Shop > Sports Trading Cards > Trading Card Singles',
      fieldValues: { teamOrBand: 'Atlanta Braves', inscription: 'To Sam' }
    });
    assert.equal(config.showMemorabiliaSection, true);
    assert.equal(config.showInscriptionField, true);
  });

  it('legacy items without a category path render exactly as before', () => {
    const config = resolveListingFormConfig({
      itemType: 'autographed_apparel',
      category: 'Jersey',
      title: 'Signed Custom Jersey'
    });
    assert.equal(config.showSizeField, true);
    assert.equal(config.showMemorabiliaSection, true);
    assert.equal(config.showInscriptionField, true);
  });
});
