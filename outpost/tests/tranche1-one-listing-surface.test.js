/**
 * Tranche 1 (One Listing Surface) acceptance tests.
 * Verifies against the Fred McGriff bat fixture:
 *   SKU OP-260727-PBHM, eBay 336898745307,
 *   current_list_price 114.99, floor 112.23, landed 79.82,
 *   empty platform_listings, null buy_it_now_price, null original_list_price.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { resolveListingPriceWithSource, resolveSingleSuggestedPrice } from '../src/utils/listingPrice.js';
import { resolveAttentionOpenTarget } from '../src/utils/attentionHelpers.js';
import { DEDUCTION_FIX_MAP } from '../src/utils/completenessFixMap.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const MCGRIFF_FIXTURE = Object.freeze({
  id: 'item-mcgriff-pbhm',
  sku: 'OP-260727-PBHM',
  item_name: 'Fred McGriff Signed Autographed Baseball Bat',
  category: 'Bat',
  athlete_person: 'Fred McGriff',
  authenticator: 'JSA',
  cert_number: 'PBHM12345',
  status: 'Listed',
  listing_status: 'Active',
  platform: 'eBay',
  ebay_listing_id: '336898745307',
  current_list_price: 114.99,
  buy_it_now_price: null,
  original_list_price: null,
  floor_price: 112.23,
  min_sell_price: 112.23,
  true_total_cost: 79.82,
  unit_price: 72.00,
  est_shipping_cost: 14.50,
  buyer_shipping_cost: 0,
  platform_fee_pct: 0.136,
  platform_flat_fee: 0.40,
  target_margin_pct: 0.15,
  platform_listings: []
});

describe('Tranche 1: One Listing Surface', () => {
  it('deletes ListingCopyModal.jsx and routes all Workspace entry points to the merged Listing tab', () => {
    const oldModalPath = path.join(outpostRoot, 'src/components/ListingCopyModal.jsx');
    assert.equal(fs.existsSync(oldModalPath), false, 'ListingCopyModal.jsx must be deleted');

    for (const rel of [
      'src/components/InventoryHubView.jsx',
      'src/components/EditItemModal.jsx',
      'src/components/edit/EditModalFooter.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/EditTabListing.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/inventory/InventoryGridRow.jsx',
      'src/utils/listingPrice.js',
      'src/utils/completenessFixMap.js',
      'src/utils/attentionHelpers.js'
    ]) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(text.includes('\u2014'), false, `${rel} must contain zero em dashes`);
      assert.equal(text.includes('ListingCopyModal'), false, `${rel} must not reference deleted ListingCopyModal`);
      assert.equal(text.includes('Open Listing Workspace'), false, `${rel} must not contain Open Listing Workspace`);
    }

    const hubSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/InventoryHubView.jsx'), 'utf8');
    assert.match(hubSrc, /setEditModalTab\('listing'\)/, 'InventoryHubView must route entry points to the merged listing tab');
    assert.equal(hubSrc.includes('copyModalItem'), false, 'InventoryHubView must not keep dead copyModalItem state');

    assert.equal(resolveAttentionOpenTarget('price_below_floor').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_above_market').tab, 'listing');
    assert.equal(DEDUCTION_FIX_MAP.price_zero_or_missing.tab, 'listing');
    assert.equal(DEDUCTION_FIX_MAP.missing_category_id.tab, 'listing');
  });

  it('resolves McGriff listing price to 114.99 sourced from current_list_price when platform_listings is empty', () => {
    const resolved = resolveListingPriceWithSource({
      item: MCGRIFF_FIXTURE,
      form: {
        current_list_price: '',
        buy_it_now_price: '',
        original_list_price: ''
      },
      platformListings: [],
      platform: 'eBay'
    });
    assert.equal(resolved.price, 114.99);
    assert.equal(resolved.formatted, '114.99');
    assert.equal(resolved.source, 'current_list_price');
    assert.equal(resolved.sourceLabel, 'Current listing price');
    assert.equal(resolved.isFallback, true);

    const fromChannel = resolveListingPriceWithSource({
      item: MCGRIFF_FIXTURE,
      form: {},
      platformListings: [{ platform_name: 'eBay', price: 119.99 }],
      platform: 'eBay'
    });
    assert.equal(fromChannel.price, 119.99);
    assert.equal(fromChannel.source, 'platform_listing');

    const suggestedComps = resolveSingleSuggestedPrice({ compsRecommended: 125, targetAskingPrice: 130, soldCount: 3 });
    assert.equal(suggestedComps.price, 125);
    assert.equal(suggestedComps.source, 'comps');
    assert.match(suggestedComps.basis, /3 sold comps/);

    const suggestedCostPlus = resolveSingleSuggestedPrice({ compsRecommended: null, targetAskingPrice: 132.5, targetMarginPct: 15 });
    assert.equal(suggestedCostPlus.price, 132.5);
    assert.equal(suggestedCostPlus.source, 'cost_plus');
    assert.match(suggestedCostPlus.basis, /15% target net margin/);
  });

  it('renders McGriff merged Listing tab with Copy, Price, Channels & Push, single Save/Push buttons, and 114.99 source label', async () => {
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

      const html = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: MCGRIFF_FIXTURE,
        initialTab: 'listing',
        onClose: () => {},
        onUpdated: () => {}
      })).replace(/<!--[\s\S]*?-->/g, '');

      // Three sections visible on one Listing surface
      assert.ok(html.includes('data-testid="listing-section-copy"'), 'Copy section must render');
      assert.ok(html.includes('data-testid="listing-section-price"'), 'Price section must render');
      assert.ok(html.includes('data-testid="listing-section-channels"'), 'Channels & Push section must render');

      // AI regeneration, comps, price controls, and push preview reachable on this single tab
      assert.ok(html.includes('Regenerate with AI'), 'AI copy regeneration must be reachable');
      assert.ok(html.includes('data-testid="single-suggested-price"'), 'Single suggested price must render');
      assert.ok(html.includes('Market Position') || html.includes('Auto-Fetch Comps') || html.includes('Sold Comps'), 'Comps controls must be reachable on the same tab');

      // Exactly one "Save final to Outpost" button and one "Push final to eBay" button
      assert.equal((html.match(/data-testid="single-save-to-outpost-btn"/g) || []).length, 1, 'Exactly one Save final to Outpost button');
      assert.equal((html.match(/data-testid="single-push-to-ebay-btn"/g) || []).length, 1, 'Exactly one Push final to eBay button');
      assert.ok(html.includes('Save final to Outpost'), 'Save button label must be Save final to Outpost');
      assert.ok(html.includes('Push final to eBay'), 'Push button label must be Push final to eBay');
      assert.ok(html.includes('never changes live eBay listings') || html.includes('Never pushes to eBay') || html.includes('Does not push to eBay'), 'Save button must explain what it does');
      assert.ok(html.includes('Nothing changes on eBay until you confirm'), 'Push button must explain what it does');

      // McGriff listing price never blank: 114.99 sourced from current_list_price, floor 112.23, landed 79.82
      assert.ok(html.includes('value="114.99"'), 'McGriff listing price input must display 114.99');
      assert.ok(html.includes('Source: Current listing price'), 'McGriff listing price source must be labeled Current listing price');
      assert.ok(html.includes('$112.23'), 'McGriff floor 112.23 must display');
      assert.ok(html.includes('$79.82'), 'McGriff landed cost 79.82 must display');

      // Pricing & Profit tab has NO duplicate editable listing price input
      const pricingHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: MCGRIFF_FIXTURE,
        initialTab: 'pricing',
        onClose: () => {},
        onUpdated: () => {}
      })).replace(/<!--[\s\S]*?-->/g, '');
      assert.ok(pricingHtml.includes('data-testid="pricing-readonly-snapshot"'), 'Pricing tab must render read-only price snapshot');
      assert.equal(pricingHtml.includes('id="listing-current-price"'), false, 'Pricing tab must not render duplicate listing price input');
      assert.equal((pricingHtml.match(/data-testid="single-save-to-outpost-btn"/g) || []).length, 1, 'Pricing tab keeps single Save to Outpost button');
    } finally {
      await vite.close();
    }
  });
});
