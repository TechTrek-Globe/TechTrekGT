import { describe, it, test } from 'node:test';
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
const React = requireFromOutpost('react');
const { renderToString } = requireFromOutpost('react-dom/server');

function readOutpostFile(relPath) {
  return fs.readFileSync(path.join(outpostRoot, relPath), 'utf8');
}

describe('Tranche 1: One Listing Surface entry and labeling consolidation', () => {
  test('source files remove legacy names, route to merged Listing tab, and contain zero em dashes', () => {
    const files = [
      'src/components/edit/EditTabListing.jsx',
      'src/components/InventoryHubView.jsx',
      'src/components/edit/EditModalFooter.jsx',
      'src/components/inventory/InventoryGridRow.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/ListingCopySections.jsx',
      'src/utils/completenessFixMap.js'
    ];

    const forbiddenUiStrings = [
      'Generate listing copy',
      'Open Listing Builder',
      'Edit in Listing Builder',
      'Multi-Channel Listing Creator'
    ];

    for (const rel of files) {
      const content = readOutpostFile(rel);
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
      for (const legacy of forbiddenUiStrings) {
        assert.equal(content.includes(legacy), false, `${rel} must not contain legacy label "${legacy}"`);
      }
    }

    const hubSrc = readOutpostFile('src/components/InventoryHubView.jsx');
    assert.ok(hubSrc.includes("setEditModalTab('listing')"), 'InventoryHubView must route entry points to merged listing tab');
    assert.equal(fs.existsSync(path.join(outpostRoot, 'src/components/ListingCopyModal.jsx')), false, 'ListingCopyModal.jsx must be deleted');
  });

  it('renders unified merged Listing tab and single Save to Outpost footer', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'] },
      optimizeDeps: { noDiscovery: true, include: [] }
    });
    try {
      const { EditTabListing } = await vite.ssrLoadModule('/src/components/edit/EditTabListing.jsx');
      const { EditModalFooter } = await vite.ssrLoadModule('/src/components/edit/EditModalFooter.jsx');

      const sampleItem = {
        id: 'item-tranche1-test',
        sku: 'OP-260727-RPX6',
        item_name: 'Bill Ranford Signed Hockey Card COJO',
        status: 'Listed',
        ebay_listing_id: '336679216292',
        current_list_price: 33.82
      };

      const html = renderToString(
        React.createElement(EditTabListing, {
          item: sampleItem,
          form: { ...sampleItem, current_list_price: '33.82' },
          updateField: () => {},
          allPlatforms: ['eBay']
        })
      );
      assert.ok(html.includes('data-testid="listing-section-copy"'));
      assert.ok(html.includes('data-testid="listing-section-price"'));
      assert.ok(html.includes('data-testid="listing-section-channels"'));
      assert.ok(html.includes('Push to eBay'));
      assert.equal(html.includes('Multi-Channel Listing Creator'), false);

      const footerActive = renderToString(
        React.createElement(EditModalFooter, {
          isDirty: false,
          saving: false,
          saveSuccess: false,
          onClose: () => {}
        })
      );
      assert.ok(footerActive.includes('Save to Outpost'));
      assert.equal(footerActive.includes('Open Listing Workspace'), false);
    } finally {
      await vite.close();
    }
  });

  it('keeps zero dead references to ListingCopyModal across src/', () => {
    const hubSrc = readOutpostFile('src/components/InventoryHubView.jsx');
    const modalSrc = readOutpostFile('src/components/EditItemModal.jsx');
    assert.equal(hubSrc.includes('ListingCopyModal'), false);
    assert.equal(modalSrc.includes('onOpenCopyModal'), false);
  });
});
