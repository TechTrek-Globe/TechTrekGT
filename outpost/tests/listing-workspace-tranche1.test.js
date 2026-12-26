import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToString } from 'react-dom/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = path.resolve(__dirname, '..');

function readOutpostFile(relPath) {
  return fs.readFileSync(path.join(outpostRoot, relPath), 'utf8');
}

describe('Tranche 1: Listing Workspace entry and labeling consolidation', () => {
  test('source files remove legacy names, wire onBackToItemDetails, and contain zero em dashes', () => {
    const files = [
      'src/components/ListingCopyModal.jsx',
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
    assert.ok(hubSrc.includes('onBackToItemDetails='), 'InventoryHubView must wire onBackToItemDetails on ListingCopyModal');

    const modalSrc = readOutpostFile('src/components/ListingCopyModal.jsx');
    const sessionBlock = modalSrc.match(/if \(isNewSession\) \{([\s\S]*?)setAiPlatformPayloads/);
    assert.ok(sessionBlock, 'ListingCopyModal must contain if (isNewSession) reset block');
    assert.ok(sessionBlock[1].includes('setShowEditor(INITIAL_WORKSPACE_STATE.showEditor)'));
    assert.ok(sessionBlock[1].includes('setPlatform(INITIAL_WORKSPACE_STATE.platform)'));
    assert.ok(sessionBlock[1].includes('setFormat(INITIAL_WORKSPACE_STATE.format)'));
  });

  it('renders identical Listing Workspace header and Back to Item Details across entry points', async () => {
    const vite = await createServer({
      root: outpostRoot,
      logLevel: 'error',
      server: { middlewareMode: true }
    });
    try {
      const {
        ListingCopyModal,
        LISTING_WORKSPACE_NAME,
        INITIAL_WORKSPACE_STATE
      } = await vite.ssrLoadModule('/src/components/ListingCopyModal.jsx');
      const { EditModalFooter } = await vite.ssrLoadModule('/src/components/edit/EditModalFooter.jsx');

      assert.equal(LISTING_WORKSPACE_NAME, 'Listing Workspace');
      assert.deepEqual(INITIAL_WORKSPACE_STATE, {
        showEditor: true,
        platform: 'ebay',
        format: 'html_preview'
      });

      const sampleItem = {
        id: 'item-tranche1-test',
        sku: 'OP-260727-RPX6',
        item_name: 'Bill Ranford Signed Hockey Card COJO',
        status: 'Listed',
        ebay_listing_id: '336679216292',
        current_list_price: 33.82
      };

      for (const launchedFromEdit of [false, true]) {
        const html = renderToString(
          React.createElement(ListingCopyModal, {
            isOpen: true,
            item: sampleItem,
            launchedFromEdit,
            onClose: () => {},
            onBackToItemDetails: () => {}
          })
        );
        assert.ok(html.includes('Listing Workspace'), `Header must show Listing Workspace (launchedFromEdit=${launchedFromEdit})`);
        assert.ok(html.includes('Back to Item Details'), `Back to Item Details must always render (launchedFromEdit=${launchedFromEdit})`);
        assert.equal(html.includes('Multi-Channel Listing Creator'), false);
        assert.equal(html.includes('>Enhanced<'), false);
      }

      const footerActive = renderToString(
        React.createElement(EditModalFooter, {
          form: { status: 'Listed', ebay_listing_id: '336679216292' },
          item: sampleItem,
          isDirty: false,
          saving: false,
          saveSuccess: false,
          onClose: () => {},
          onOpenCopyModal: () => {}
        })
      );
      assert.ok(footerActive.includes('Open Listing Workspace'));
      assert.equal(footerActive.includes('Push to eBay'), false);
      assert.equal(footerActive.includes('Publish to eBay'), false);

      const footerSold = renderToString(
        React.createElement(EditModalFooter, {
          form: { status: 'Sold', ebay_listing_id: '336679216292' },
          item: { ...sampleItem, status: 'Sold' },
          isDirty: false,
          saving: false,
          saveSuccess: false,
          onClose: () => {},
          onOpenCopyModal: () => {}
        })
      );
      assert.equal(footerSold.includes('Open Listing Workspace'), false);
    } finally {
      await vite.close();
    }
  });
});
