/**
 * Tranche 2 (One Price Story) acceptance tests.
 * Verifies the single Suggested price resolver, plain-language basis,
 * owner-friendly source labels, ListingCopySections removal, and docs entry.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveListingPriceWithSource,
  resolveSingleSuggestedPrice,
  extractMarketPriceContext
} from '../src/utils/listingPrice.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = path.resolve(__dirname, '..');

describe('Tranche 2: One Price Story', () => {
  it('deletes ListingCopySections.jsx and drops its stale test imports', () => {
    assert.equal(fs.existsSync(path.join(outpostRoot, 'src/components/edit/ListingCopySections.jsx')), false);
    for (const rel of ['tests/item-modal-tab-consolidation.test.js', 'tests/listing-workspace-tranche1.test.js']) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(text.includes('ListingCopySections'), false, `${rel} must not reference ListingCopySections`);
    }
  });

  it('labels the McGriff listing price source in owner-friendly wording', () => {
    const item = {
      id: 'item-mcgriff-pbhm',
      sku: 'OP-260727-PBHM',
      platform: 'eBay',
      current_list_price: 114.99,
      buy_it_now_price: null,
      original_list_price: null,
      platform_listings: []
    };
    const resolved = resolveListingPriceWithSource({ item, form: {} });
    assert.equal(resolved.price, 114.99);
    assert.equal(resolved.source, 'current_list_price');
    assert.equal(resolved.sourceLabel, 'Current listing price');
    assert.equal(resolved.sourceLabel.includes('current_list_price'), false);
  });

  it('builds the plain-language comps basis for the McGriff evidence', () => {
    const suggested = resolveSingleSuggestedPrice({
      compsRecommended: 222.99,
      soldComps: [],
      activeComps: [200, 201, 202, 203, 204, 205, 206, 207, 208],
      landedMedian: 235.98
    });
    assert.equal(suggested.price, 222.99);
    assert.equal(suggested.source, 'comps');
    assert.equal(suggested.basis, 'Suggested $222.99, based on 9 active comps, landed median $235.98, no sold comps');
  });

  it('states sold comp counts separately and plainly when none exist', () => {
    const withSold = resolveSingleSuggestedPrice({
      compsRecommended: 125,
      soldComps: [120, 122, 125],
      activeComps: [100, 110, 130]
    });
    assert.match(withSold.basis, /3 active comps and 3 sold comps/);
    assert.equal((withSold.basis.match(/based on/gi) || []).length, 1, 'basis must not duplicate "based on"');
    const withoutSold = resolveSingleSuggestedPrice({
      compsRecommended: 222.99,
      activeComps: [200, 201, 202, 203, 204, 205, 206, 207, 208],
      landedMedian: 235.98
    });
    assert.match(withoutSold.basis, /no sold comps/);
  });

  it('extracts fetched comp counts, landed median, and market range over manual slots', () => {
    const ctx = extractMarketPriceContext({
      compsDraft: { recommended_list_price: 222.99, active_comps: [], sold_comps: [] },
      snapshotData: {
        entries: Array.from({ length: 9 }, (_, i) => ({ id: `a-${i}` })),
        sold_comps: [],
        guidance: {
          suggested_price: 222.99,
          benchmark: 235.98,
          p25_landed: 210.0,
          p75_landed: 260.0
        }
      },
      soldSlots: [],
      activeSlots: [219.99, 228.64]
    });
    assert.equal(ctx.activeCount, 9);
    assert.equal(ctx.soldCount, 0);
    assert.equal(ctx.landedMedian, 235.98);
    assert.deepEqual(ctx.marketRange, { min: 210.0, max: 260.0, basis: 'landed' });
    const suggested = resolveSingleSuggestedPrice({
      compsRecommended: ctx.compsRecommended,
      activeCount: ctx.activeCount,
      soldCount: ctx.soldCount,
      landedMedian: ctx.landedMedian
    });
    assert.equal(suggested.price, 222.99);
    assert.equal(suggested.basis, 'Suggested $222.99, based on 9 active comps, landed median $235.98, no sold comps');
  });

  it('wires resolveSingleSuggestedPrice across all claimed surfaces with no competing Suggested labels', () => {
    const wiredSurfaces = [
      'src/components/edit/EditTabListing.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/edit/EditTabComps.jsx',
      'src/components/comps/MarketPositionCard.jsx',
      'src/components/AttentionView.jsx',
      'src/components/inventory/InventoryGridRow.jsx'
    ];
    for (const rel of wiredSurfaces) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.ok(text.includes('resolveSingleSuggestedPrice'), `${rel} must call resolveSingleSuggestedPrice`);
    }

    const listing = fs.readFileSync(path.join(outpostRoot, 'src/components/edit/EditTabListing.jsx'), 'utf8');
    assert.ok(listing.includes('Cost-plus target'));
    assert.ok(listing.includes('Market median (landed)'));
    assert.ok(listing.includes('Market range'));

    const financials = fs.readFileSync(path.join(outpostRoot, 'src/components/edit/EditTabFinancials.jsx'), 'utf8');
    assert.ok(financials.includes('financials-suggested-snapshot'));
    assert.ok(financials.includes('singleSuggested.basis'));

    const marketCard = fs.readFileSync(path.join(outpostRoot, 'src/components/comps/MarketPositionCard.jsx'), 'utf8');
    assert.ok(marketCard.includes('Market range (landed, p25 / p75)'));
    assert.equal(marketCard.includes('Suggested / Floor'), false);
    assert.equal(marketCard.includes('At suggested:'), false);

    const fbPanel = fs.readFileSync(path.join(outpostRoot, 'src/components/listing/FacebookListingPanel.jsx'), 'utf8');
    assert.ok(fbPanel.includes('Use Local Target'));
    assert.equal(fbPanel.includes('Use Suggested'), false);

    const userSettings = fs.readFileSync(path.join(outpostRoot, 'src/utils/userSettings.js'), 'utf8');
    assert.ok(userSettings.includes('Stored Target List'));
    assert.equal(userSettings.includes("'Suggested List'"), false);

    const drawer = fs.readFileSync(path.join(outpostRoot, 'src/components/listing/LiveCompsMarginDrawer.jsx'), 'utf8');
    assert.ok(drawer.includes('Market median ({medianBasisKind})'));
    assert.ok(drawer.includes('Use Median ({medianBasisKind})'));
    assert.ok(drawer.includes("applyPrice(compsSummary.median, 'median')"));
  });

  it('keeps the cost-plus basis note for the cost-plus target', () => {
    const costPlus = resolveSingleSuggestedPrice({ compsRecommended: null, targetAskingPrice: 129.06, targetMarginPct: 15 });
    assert.equal(costPlus.price, 129.06);
    assert.equal(costPlus.source, 'cost_plus');
    assert.match(costPlus.basis, /Cost-plus target \(15% target net margin\)/);
  });

  it('contains zero em dashes in changed source files', () => {
    const files = [
      'src/utils/listingPrice.js',
      'src/components/edit/EditTabListing.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/edit/EditTabComps.jsx',
      'src/components/comps/MarketPositionCard.jsx',
      'src/components/listing/FacebookListingPanel.jsx',
      'src/components/listing/LiveCompsMarginDrawer.jsx',
      'src/components/AttentionView.jsx',
      'src/components/inventory/InventoryGridRow.jsx',
      'src/utils/userSettings.js',
      'tests/tranche2-one-price-story.test.js'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(/[\u2013\u2014]/.test(text), false, `${rel} must contain zero em dashes or en dashes`);
    }
  });

  it('appends the Tranche 1 bloat and Tranche 2 audit entries to docs/agent-failures.md', () => {
    const text = fs.readFileSync(path.join(outpostRoot, 'docs/agent-failures.md'), 'utf8');
    assert.ok(text.includes('- 2026-12-28 | Outpost Tracker | Tranche 1 left unmounted ListingCopySections.jsx behind for future cleanup | Rule: delete obsolete files and update their test imports in the same change.'));
    assert.ok(text.includes('- 2026-12-28 | Outpost Tracker | Cline Tranche 2 overclaimed multi-surface resolveSingleSuggestedPrice wiring in docs while leaving MarketPositionCard, FacebookListingPanel, EditTabFinancials snapshot, and fetched comp inputs incomplete | Rule: require a grep/SSR assertion per claimed surface before updating 03_features.md and 04_state.md.'));
  });
});
