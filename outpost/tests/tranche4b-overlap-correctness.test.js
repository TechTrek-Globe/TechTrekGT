/**
 * Tranche 4B (Overlap and Correctness Sweep: items 4b and 4g) acceptance tests.
 * Evidence fixture: Fred McGriff bat OP-260727-PBHM (eBay 336898745307).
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
  cleanAspectKeyDisplay,
  dedupeAspectMapKeys,
  normalizeExplicitAspects,
  resolveOutpostComparableAspects
} from '../functions/utils/ebayAspects.js';
import { normalizeAspectKeyAlias } from '../functions/utils/syncSnapshot.js';
import {
  normalizeAspectsForPayload,
  buildPushAspectsPatch
} from '../src/utils/ebayAspectsForm.js';
import {
  buildFormFromItem,
  buildItemPayloadFromForm
} from '../src/utils/itemFormMapper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const MCGRIFF_FIXTURE = Object.freeze({
  id: 'item-mcgriff-pbhm',
  sku: 'OP-260727-PBHM',
  item_name: 'Fred McGriff Signed Autographed Baseball Bat',
  ebay_title: 'Fred McGriff Signed Baseball Bat Crime Dog JSA Authenticated',
  category: 'Bat',
  athlete_person: 'Fred McGriff',
  team_or_band: 'Atlanta Braves',
  sport_genre: 'Baseball',
  brand: 'Rawlings',
  authenticator: 'JSA',
  cert_number: 'PBHM12345',
  cert_verified: 1,
  item_condition: 'Like New',
  condition_notes: 'Clean barrel, crisp blue ink signature with JSA hologram intact.',
  notes: 'INTERNAL_ONLY_LOT_REF_998877',
  included_in_sale: 'Signed bat and JSA COA card',
  status: 'Listed',
  listing_status: 'Active',
  platform: 'eBay',
  ebay_listing_id: '336898745307',
  current_list_price: 114.99,
  floor_price: 112.23,
  min_sell_price: 112.23,
  true_total_cost: 79.82,
  unit_price: 72.00,
  est_shipping_cost: 14.50,
  buyer_shipping_cost: 0,
  platform_fee_pct: 0.136,
  platform_flat_fee: 0.40,
  target_margin_pct: 0.15,
  is_vinescout: 0,
  attributes: JSON.stringify({
    specs: 'Barrel: Black\nBrand: Rawlings',
    features: 'Hand-signed in blue ink\nJSA Witness hologram',
    condition_header: 'AUTHENTIC HAND-SIGNED BAT',
    ebay_aspects: {
      'Brand:': ['Rawlings'],
      Brand: ['Rawlings'],
      '  sport :  ': ['Baseball'],
      Sport: 'Baseball',
      Player: ['Fred McGriff']
    },
    ebay_aspects_required: ['Brand:', 'Sport']
  })
});

const VINE_FIXTURE = Object.freeze({
  ...MCGRIFF_FIXTURE,
  id: 'item-vine-test',
  sku: 'OP-261228-VINE',
  item_name: 'Vine Test Widget',
  ebay_listing_id: '',
  status: 'Available',
  is_vinescout: 1,
  asin: 'B0VINE1234',
  order_id: '111-2222333-4444555',
  etv: 49.99,
  tax_cost: 11.00,
  attributes: JSON.stringify({ ebay_aspects: { 'Brand:': 'Acme', Brand: 'Acme' } })
});

describe('Tranche 4B: (4b-aspects) Aspect key normalization', () => {
  it('dedupes trailing-colon, whitespace, and casing variants into one canonical Brand key', () => {
    assert.equal(cleanAspectKeyDisplay('Brand:'), 'Brand');
    assert.equal(cleanAspectKeyDisplay('  brand :  '), 'brand');
    assert.equal(normalizeAspectKeyAlias('Brand:'), 'brand');
    assert.equal(normalizeAspectKeyAlias('  BRAND : '), 'brand');

    const deduped = dedupeAspectMapKeys({
      'Brand:': 'Rawlings',
      Brand: 'Rawlings',
      '  sport :  ': ['Baseball'],
      Sport: 'Baseball'
    });
    assert.deepEqual(deduped, { Brand: 'Rawlings', Sport: 'Baseball' });

    const merged = dedupeAspectMapKeys(
      { 'brand:': ['Rawlings'], Brand: ['Louisville Slugger'] },
      { alwaysArray: true }
    );
    assert.deepEqual(merged, { Brand: ['Rawlings', 'Louisville Slugger'] });

    const preserved = dedupeAspectMapKeys(
      { 'Brand:': ['Rawlings'], Brand: ['Rawlings'] },
      { preserveArrayShape: true }
    );
    assert.deepEqual(preserved, { Brand: ['Rawlings'] });

    const payload = normalizeAspectsForPayload(
      { 'Brand:': 'Rawlings', Brand: 'Rawlings', 'Sport:': 'Baseball' },
      ['Brand:', 'Brand', ' Sport ']
    );
    assert.deepEqual(payload.ebay_aspects, { Brand: 'Rawlings', Sport: 'Baseball' });
    assert.deepEqual(payload.ebay_aspects_required, ['Brand', 'Sport']);

    const pushPatch = buildPushAspectsPatch(
      { 'Brand:': ['Rawlings'], 'Sport:': ['Baseball'] },
      { Brand: ['Louisville Slugger'] }
    );
    assert.deepEqual(pushPatch, { Brand: ['Louisville Slugger'], Sport: ['Baseball'] });

    const explicitNorm = normalizeExplicitAspects({ 'Brand:': 'Rawlings', Brand: 'Rawlings' });
    assert.deepEqual(explicitNorm, { Brand: ['Rawlings'] });

    const comparable = resolveOutpostComparableAspects(
      { brand: 'Rawlings', sport_genre: 'Baseball' },
      { ebay_aspects: { 'Brand:': ['Rawlings'], Brand: ['Rawlings'] } }
    );
    assert.deepEqual(comparable.Brand, ['Rawlings']);
    assert.equal(comparable['Brand:'], undefined);
  });

  it('normalizes aspect keys on load and save without duplicating condition_notes into condition_subheader', () => {
    const form = buildFormFromItem(MCGRIFF_FIXTURE);
    assert.deepEqual(form.ebay_aspects, {
      Brand: 'Rawlings',
      Sport: 'Baseball',
      Player: 'Fred McGriff'
    });
    assert.equal(form.condition_notes, 'Clean barrel, crisp blue ink signature with JSA hologram intact.');
    assert.equal(form.condition_subheader, '', 'buildFormFromItem must not duplicate condition_notes into condition_subheader');

    const savePayload = buildItemPayloadFromForm({
      ...form,
      condition_subheader: 'Legacy subheader value',
      ebay_aspects: { 'Brand:': 'Rawlings', Brand: 'Rawlings', Sport: 'Baseball' }
    });
    assert.deepEqual(savePayload.ebay_aspects, { Brand: 'Rawlings', Sport: 'Baseball' });
    assert.equal(savePayload.condition_notes, 'Clean barrel, crisp blue ink signature with JSA hologram intact.');
    assert.equal(savePayload.condition_subheader, 'Legacy subheader value', 'existing condition_subheader preserved without silent loss');
  });
});

describe('Tranche 4B: (4b-fields) and (4g) SSR verification', () => {
  it('renders single canonical editable fields on Details/Listing and enforces conditional Vine rules', async () => {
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
      const { EditItemModal } = await vite.ssrLoadModule('/src/components/EditItemModal.jsx');

      const renderModal = (item, initialTab, initialFixGuide = null) =>
        renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item,
          initialTab,
          initialFixGuide,
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');

      // McGriff Details tab: condition_notes editable ONCE; ebay_title & included_in_sale read-only; no Vine tab or Link VineScout button
      const detailsHtml = renderModal(MCGRIFF_FIXTURE, 'details');
      assert.ok(detailsHtml.includes('data-testid="details-condition-notes-input"'), 'Details hosts single editable condition_notes');
      assert.ok(detailsHtml.includes('data-testid="details-ebay-title-readonly"'), 'Details renders eBay Title read-only');
      assert.ok(detailsHtml.includes('Fred McGriff Signed Baseball Bat Crime Dog JSA Authenticated'));
      assert.equal(detailsHtml.includes('placeholder="Seeded from live eBay title'), false, 'Details must not render editable eBay Title input');
      assert.equal(detailsHtml.includes('Link VineScout'), false, 'Duplicate Link VineScout button must be removed');
      assert.equal(detailsHtml.includes('>Vine<'), false, 'Vine tab must stay hidden for non-Vine item');
      assert.ok(detailsHtml.includes('role="switch"'), 'Details keeps the Vine Item toggle switch');

      // McGriff Listing tab (drawer expanded via fix-anchor-listing-specs): condition notes read-only; internal notes do not leak
      const listingHtml = renderModal(MCGRIFF_FIXTURE, 'listing', {
        code: 'description_short',
        tab: 'listing',
        anchorId: 'fix-anchor-listing-specs',
        title: 'Expand Description',
        instructions: 'Expand description.'
      });
      assert.ok(listingHtml.includes('data-testid="listing-condition-notes-readonly"'), 'Listing renders condition notes read-only');
      assert.ok(listingHtml.includes('Clean barrel, crisp blue ink signature with JSA hologram intact.'));
      assert.equal(listingHtml.includes('data-testid="details-condition-notes-input"'), false);
      assert.equal(listingHtml.includes('INTERNAL_ONLY_LOT_REF_998877'), false, 'Private internal notes must never leak into Listing');

      // McGriff with empty condition_notes must still NOT leak private internal notes into Listing copy
      const emptyCondMcgriff = { ...MCGRIFF_FIXTURE, condition_notes: '' };
      const emptyCondListingHtml = renderModal(emptyCondMcgriff, 'listing', {
        code: 'description_short',
        tab: 'listing',
        anchorId: 'fix-anchor-listing-specs',
        title: 'Expand Description',
        instructions: 'Expand description.'
      });
      assert.equal(emptyCondListingHtml.includes('INTERNAL_ONLY_LOT_REF_998877'), false, 'Private internal notes must never populate buyer-facing description fallback');

      // Vine item: conditional Vine tab appears ONCE; zero Vine identifiers/ETV outside Vine tab
      const vineDetailsHtml = renderModal(VINE_FIXTURE, 'details');
      assert.equal((vineDetailsHtml.match(/role="tab"[^>]*>[\s\S]*?>Vine<\/span>/g) || []).length, 1, 'Vine tab must appear once');
      assert.equal(vineDetailsHtml.includes('Link VineScout'), false, 'No duplicate VineScout button on Details');
      assert.equal(vineDetailsHtml.includes('B0VINE1234'), false, 'ASIN must not appear outside Vine tab');

      const vinePricingHtml = renderModal(VINE_FIXTURE, 'pricing');
      assert.equal(vinePricingHtml.includes('Estimated Tax Value (ETV)'), false, 'No Vine ETV strip on Pricing tab');
      assert.equal(vinePricingHtml.includes('B0VINE1234'), false, 'ASIN must not appear on Pricing tab');

      const vineTabHtml = renderModal(VINE_FIXTURE, 'vine');
      assert.ok(vineTabHtml.includes('B0VINE1234'), 'ASIN renders inside Vine tab');
      assert.ok(vineTabHtml.includes('49.99'), 'ETV renders inside Vine tab');

      // Non-Vine item with retained hidden Vine data: does not leak ASIN/Order ID outside Vine tab
      const hiddenVineDetailsHtml = renderModal({
        ...VINE_FIXTURE,
        is_vinescout: 0,
        attributes: JSON.stringify({ is_vinescout: false, ebay_aspects: { 'Brand:': 'Acme', Brand: 'Acme' } })
      }, 'details');
      assert.equal(hiddenVineDetailsHtml.includes('B0VINE1234'), false, 'Hidden ASIN must not render on Details');
      assert.equal(hiddenVineDetailsHtml.includes('111-2222333-4444555'), false, 'Hidden Order ID must not render on Details');
      assert.ok(hiddenVineDetailsHtml.includes('Saved Vine details retained while hidden.'));
    } finally {
      await vite.close();
    }
  });

  it('contains zero em dashes across all Tranche 4B edited files', () => {
    for (const rel of [
      'functions/utils/ebayAspects.js',
      'functions/utils/syncSnapshot.js',
      'functions/api/items/[id].js',
      'functions/api/items/index.js',
      'src/utils/ebayAspectsForm.js',
      'src/utils/itemFormMapper.js',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/EditTabListing.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/edit/EditTabVineScout.jsx',
      'tests/tranche4b-overlap-correctness.test.js'
    ]) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${rel} must contain zero em dashes`);
    }
  });
});
