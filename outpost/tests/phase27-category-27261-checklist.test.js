/**
 * Phase 2.7 tests: Category 27261 (Bats) taxonomy and metadata edit-time checklist
 * merged into Readiness and Listing tabs with zero new tabs.
 *
 * Fixture shape: Fred McGriff bat OP-260727-PBHM
 *   id: item-e0552ddd-c68f-48e9-b61a-617cac4e31d8
 *   eBay: 336898745307, Category 27261, date_listed: 2026-11-15
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  CATEGORY_27261_ID,
  CHECKLIST_OWNER_HEADER,
  buildAspectInputId,
  evaluateCategoryChecklist,
  evaluateConditionPolicySummary,
  evaluateCapabilityStatusRows
} from '../src/utils/categoryChecklist.js';
import {
  buildFormFromItem,
  isItemFormDirty,
  applyHydrationToBaseline
} from '../src/utils/itemFormMapper.js';
import { ITEM_MODAL_TABS } from '../src/utils/itemModalTabs.js';
import { computeDaysOnMarket } from '../functions/utils/auction.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const MCGRIFF_ID = 'item-e0552ddd-c68f-48e9-b61a-617cac4e31d8';

function makeMcGriffItem() {
  return {
    id: MCGRIFF_ID,
    sku: 'OP-260727-PBHM',
    item_name: 'Fred McGriff Signed Autographed Louisville Slugger Bat',
    category: 'Bat',
    athlete_person: 'Fred McGriff',
    brand: 'Louisville Slugger',
    authenticator: 'JSA',
    cert_number: 'PBHM12345',
    cert_verified: 1,
    item_condition: 'Like New',
    condition_notes: 'Clean barrel, crisp autograph with hologram intact.',
    status: 'Listed',
    listing_status: 'Active',
    platform: 'eBay',
    ebay_listing_id: '336898745307',
    date_listed: '2026-11-15',
    current_list_price: 114.99,
    floor_price: 98.93,
    min_sell_price: 98.93,
    true_total_cost: 79.82,
    est_shipping_cost: 14.50,
    buyer_shipping_cost: 12.99,
    attributes: JSON.stringify({
      brand: 'Louisville Slugger',
      category_id: '27261',
      category_path: 'Sports Mem, Cards & Fan Shop > Autographs-Original > Baseball-MLB > Bats',
      condition_notes: 'Clean barrel, crisp autograph with hologram intact.',
      condition_subheader: 'Clean barrel, crisp autograph with hologram intact.',
      ebay_aspects: {
        Brand: 'Louisville Slugger',
        'Brand:': 'Louisville Slugger',
        Player: ['Fred McGriff']
      },
      ebay_aspects_required: ['Brand', 'Player']
    })
  };
}

const BATS_ASPECT_DEFS = [
  { name: 'Player', required: true, mode: 'FREE_TEXT', values: [] },
  { name: 'Brand', required: true, mode: 'FREE_TEXT', values: [] },
  { name: 'Sport', required: false, mode: 'SELECTION_ONLY', values: ['Baseball', 'Softball'] },
  { name: 'Autograph Format', required: false, mode: 'SELECTION_ONLY', values: ['Hard Signed', 'Cut'] },
  { name: 'Bat Length', required: false, mode: 'FREE_TEXT', values: [] },
  { name: 'Autograph Authentication', required: false, mode: 'FREE_TEXT', values: [] }
];

const POLICY_NOT_REQUIRED = {
  category_id: '27261',
  item_condition_required: false,
  condition_options: [],
  allowed_inventory_conditions: [],
  requires_descriptors: false,
  policy_not_required: true,
  fallback: true
};

describe('Phase 2.7 Category 27261 (Bats) checklist', () => {
  it('evaluates Category 27261 required vs recommended aspects, SELECTION_ONLY validation, verified precedence, and deduped Brand', () => {
    const item = makeMcGriffItem();
    const form = buildFormFromItem(item);

    // Override ebay_aspects with a conflicting unverified Brand and invalid SELECTION_ONLY Sport value
    const formWithConflicts = {
      ...form,
      ebay_aspects: {
        Brand: 'Wrong AI Brand',
        'Brand:': 'Louisville Slugger',
        Player: ['Fred McGriff'],
        Sport: 'Cricket'
      }
    };

    const result = evaluateCategoryChecklist({
      item,
      form: formWithConflicts,
      aspectDefs: BATS_ASPECT_DEFS,
      categoryConditions: POLICY_NOT_REQUIRED,
      capabilityFlags: { catalog_mapping: false, listing_extras: false }
    });

    assert.equal(result.categoryId, CATEGORY_27261_ID);
    assert.equal(result.isBatsCategory, true);
    assert.ok(result.header.line.includes('$0.00'));
    assert.equal(result.header.cost, '$0.00');

    // Exactly one Brand entry, and verified record Brand wins over AI aspect value
    const brandEntries = result.items.filter(it => it.normalizedKey === 'brand');
    assert.equal(brandEntries.length, 1);
    assert.equal(brandEntries[0].status, 'complete');
    assert.equal(brandEntries[0].currentValue, 'Louisville Slugger');
    assert.equal(brandEntries[0].source, 'verified');

    // Invalid SELECTION_ONLY Sport flagged for review
    const sportEntry = result.items.find(it => it.normalizedKey === 'sport');
    assert.ok(sportEntry);
    assert.equal(sportEntry.status, 'needs_review');
    assert.match(sportEntry.label, /Choose a listed option/i);

    // Missing Bats metadata surfaced in plain English with exact EbayAspectFields focus IDs
    const autoEntry = result.items.find(it => it.normalizedKey === 'autograph format');
    assert.ok(autoEntry);
    assert.equal(autoEntry.status, 'missing');
    assert.equal(autoEntry.label, 'Missing autograph type');
    assert.equal(autoEntry.focusInputId, buildAspectInputId('Autograph Format'));

    const lengthEntry = result.items.find(it => it.normalizedKey === 'bat length');
    assert.ok(lengthEntry);
    assert.equal(lengthEntry.status, 'missing');
    assert.equal(lengthEntry.label, 'Confirm bat length');

    // Verified authenticator satisfies Autograph Authentication
    const authEntry = result.items.find(it => it.normalizedKey === 'autograph authentication');
    assert.ok(authEntry);
    assert.equal(authEntry.status, 'complete');
    assert.equal(authEntry.currentValue, 'JSA #PBHM12345');

    // Degrades sensibly for non-27261 categories such as 27269
    const otherCat = evaluateCategoryChecklist({
      item: { ...item, attributes: JSON.stringify({ category_id: '27269' }) },
      form: { ...form, category_id: '27269', ebay_aspects: {} },
      aspectDefs: [],
      categoryConditions: null,
      capabilityFlags: null
    });
    assert.equal(otherCat.isBatsCategory, false);
    assert.equal(otherCat.items.length, 0);
    assert.ok(otherCat.emptyNote.length > 0);
  });

  it('renders plain-English policy_not_required summary with zero internal policy IDs or scope names', () => {
    const summary = evaluateConditionPolicySummary(POLICY_NOT_REQUIRED, '27261');
    assert.equal(summary.status, 'standard_allowed');
    assert.match(summary.label, /Standard conditions allowed/i);
    assert.match(summary.note, /Standard item conditions are allowed/i);
    assert.equal(/\d{4,}/.test(summary.note), false);
    assert.equal(/sell\.|commerce\.|buy\./i.test(summary.note), false);
  });

  it('degrades capability rows cleanly in plain English when ungranted and enables when granted', () => {
    const ungranted = evaluateCapabilityStatusRows({ catalog_mapping: false, listing_extras: false });
    assert.equal(ungranted.length, 2);
    for (const row of ungranted) {
      assert.equal(row.ready, false);
      assert.equal(row.statusText, 'Available after updating eBay permissions');
      assert.equal(/sell\.|commerce\./i.test(`${row.label} ${row.statusText}`), false);
    }

    const granted = evaluateCapabilityStatusRows({ catalog_mapping: true, listing_extras: true });
    assert.equal(granted.every(r => r.ready), true);
  });

  it('preserves clean open dirty-state hygiene and computes days_on_market dynamically from 2026-11-15', () => {
    const item = makeMcGriffItem();
    const form = buildFormFromItem(item);
    const initialForm = buildFormFromItem(item);

    assert.equal(isItemFormDirty(form, initialForm), false);
    assert.deepEqual(Object.keys(form.ebay_aspects).sort(), ['Brand', 'Player']);

    const hydratedPatch = {
      category_path: 'Sports Mem, Cards & Fan Shop > Autographs-Original > Baseball-MLB > Bats',
      ebay_aspects: { Brand: 'Louisville Slugger', Player: ['Fred McGriff'] },
      ebay_aspects_required: ['Brand', 'Player']
    };
    const nextForm = { ...form, ...hydratedPatch };
    const nextInitial = applyHydrationToBaseline(form, initialForm, hydratedPatch);
    assert.equal(isItemFormDirty(nextForm, nextInitial), false);

    const days = computeDaysOnMarket(item, '2026-12-29');
    assert.ok(Number.isFinite(days) && days > 0, `expected dynamic days_on_market > 0, got ${days}`);
    assert.equal(days, 44);
  });

  it('keeps EditItemModal tab count unchanged and removes ListingDetailsForm from ebayConditionPolicy.js', () => {
    assert.equal(ITEM_MODAL_TABS.length, 6);
    const policySrc = fs.readFileSync(path.join(outpostRoot, 'functions/utils/ebayConditionPolicy.js'), 'utf8');
    assert.equal(policySrc.includes('ListingDetailsForm'), false);
  });

  it('renders Category 27261 checklist in EditTabReadiness and aligned bar in EditTabListing via SSR', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditTabReadiness } = await vite.ssrLoadModule('/src/components/edit/EditTabReadiness.jsx');
      const { EditTabListing } = await vite.ssrLoadModule('/src/components/edit/EditTabListing.jsx');

      const item = makeMcGriffItem();
      const form = buildFormFromItem(item);

      const readinessHtml = renderToString(React.createElement(EditTabReadiness, {
        item,
        form,
        aspectDefs: BATS_ASPECT_DEFS,
        categoryConditions: POLICY_NOT_REQUIRED,
        capabilityFlags: { catalog_mapping: false, listing_extras: false },
        completeness: null
      })).replace(/<!--[\s\S]*?-->/g, '');

      assert.ok(readinessHtml.includes('data-testid="category-metadata-checklist"'));
      assert.ok(readinessHtml.includes(CHECKLIST_OWNER_HEADER.cost));
      assert.ok(readinessHtml.includes('Standard conditions allowed'));
      assert.ok(readinessHtml.includes('Missing autograph type'));
      assert.ok(readinessHtml.includes('Confirm bat length'));
      assert.ok(readinessHtml.includes('Available after updating eBay permissions'));
      assert.ok(readinessHtml.includes('data-testid="checklist-jump-autograph_format"'));

      const listingHtml = renderToString(React.createElement(EditTabListing, {
        item,
        form,
        updateField: () => {},
        categoryConditionsProp: POLICY_NOT_REQUIRED,
        aspectDefsProp: BATS_ASPECT_DEFS,
        aspectsLoadingProp: false,
        aspectsErrorProp: '',
        capabilityFlags: { catalog_mapping: false, listing_extras: false },
        platformListings: []
      })).replace(/<!--[\s\S]*?-->/g, '');

      assert.ok(listingHtml.includes('data-testid="listing-category-checklist-bar"'));
      assert.ok(listingHtml.includes('data-testid="listing-policy-not-required-note"'));
      assert.ok(listingHtml.includes('data-testid="listing-capability-status-line"'));
      assert.ok(listingHtml.includes('Available after updating eBay permissions'));
      assert.ok(listingHtml.includes('id="listing-aspect-autograph-format"'));
      const aspectEditorMatches = listingHtml.match(/eBay Item Specifics/g) || [];
      assert.equal(aspectEditorMatches.length, 1, 'must not render duplicate aspect editors');
    } finally {
      await vite.close();
    }
  });

  it('passes static copy scan on Phase 2.7 UI files (zero raw scopes, API names, HTTP leaks, or em dashes)', () => {
    const files = [
      'src/utils/categoryChecklist.js',
      'src/components/edit/EditTabReadiness.jsx',
      'src/components/edit/EditTabListing.jsx',
      'src/components/EditItemModal.jsx'
    ];
    const forbidden = [
      { label: 'em dash', re: /\u2014/ },
      { label: 'sell.listing', re: /sell\.listing/i },
      { label: 'commerce.catalog', re: /commerce\.catalog/i },
      { label: 'sell.inventory.mapping', re: /sell\.inventory\.mapping/i },
      { label: 'buy.marketplace', re: /buy\.marketplace/i },
      { label: 'Browse API', re: /Browse API/i },
      { label: 'Marketplace Insights', re: /Marketplace Insights/i }
    ];

    for (const rel of files) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      for (const rule of forbidden) {
        assert.equal(rule.re.test(content), false, `Found "${rule.label}" in ${rel}`);
      }
    }
  });
});
