import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));
const editTabListingPath = path.join(outpostRoot, 'src/components/edit/EditTabListing.jsx');
const syncDiffModalPath = path.join(outpostRoot, 'src/components/sync/SyncDiffModal.jsx');

describe('Merged EditTabListing single Push to eBay action', () => {
  it('maintains modal stacking order and zero em dashes', () => {
    const listingSrc = fs.readFileSync(editTabListingPath, 'utf8');
    const syncSrc = fs.readFileSync(syncDiffModalPath, 'utf8');

    assert.ok(syncSrc.includes('z-[70]'), 'SyncDiffModal must remain at z-[70] above EditItemModal');
    assert.ok(syncSrc.includes('createPortal(modalNode, document.body)'), 'SyncDiffModal must render via body portal');
    assert.equal(listingSrc.includes('\u2014'), false, 'EditTabListing.jsx must not contain em dashes');
  });

  it('renders single Push to eBay button on Listed items and hides it on Sold items', async () => {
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
      const { EditTabListing } = await vite.ssrLoadModule('/src/components/edit/EditTabListing.jsx');

      const listedItem = {
        id: 'item-sp-listed',
        sku: 'OP-261226-SP01',
        item_name: 'Signed Helmet Listed',
        status: 'Listed',
        listing_status: 'Active',
        ebay_listing_id: '336999000111',
        platform: 'eBay',
        unit_price: 50,
        true_total_cost: 60,
        current_list_price: 150,
        est_shipping_cost: 6.95,
        target_margin_pct: 0.2
      };

      const listedHtml = renderToString(
        React.createElement(EditTabListing, {
          item: listedItem,
          form: { ...listedItem, current_list_price: '150.00' },
          updateField: () => {},
          allPlatforms: ['eBay']
        })
      ).replace(/<!--\s*-->/g, '');
      assert.equal((listedHtml.match(/data-testid="single-push-to-ebay-btn"/g) || []).length, 1);
      assert.ok(listedHtml.includes('Push to eBay'));
      assert.ok(listedHtml.includes('Nothing changes on eBay until you confirm'));

      const soldHtml = renderToString(
        React.createElement(EditTabListing, {
          item: { ...listedItem, id: 'item-sp-sold', status: 'Sold', listing_status: 'Sold' },
          form: { ...listedItem, status: 'Sold', listing_status: 'Sold', current_list_price: '150.00' },
          updateField: () => {},
          allPlatforms: ['eBay']
        })
      );
      assert.equal(soldHtml.includes('data-testid="single-push-to-ebay-btn"'), false);
    } finally {
      await vite.close();
    }
  });
});
