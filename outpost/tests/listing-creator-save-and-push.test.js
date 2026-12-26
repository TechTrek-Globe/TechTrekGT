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
const listingCopyModalPath = path.join(outpostRoot, 'src/components/ListingCopyModal.jsx');
const syncDiffModalPath = path.join(outpostRoot, 'src/components/sync/SyncDiffModal.jsx');

describe('ListingCopyModal Save & Push to eBay header action', () => {
  it('maintains modal stacking order and zero em dashes', () => {
    const listingSrc = fs.readFileSync(listingCopyModalPath, 'utf8');
    const syncSrc = fs.readFileSync(syncDiffModalPath, 'utf8');

    assert.ok(listingSrc.includes('z-[60]'), 'ListingCopyModal must remain at z-[60]');
    assert.ok(syncSrc.includes('z-[70]'), 'SyncDiffModal must remain at z-[70] above ListingCopyModal');
    assert.ok(syncSrc.includes('createPortal(modalNode, document.body)'), 'SyncDiffModal must render via body portal');
    assert.equal(listingSrc.includes('\u2014'), false, 'ListingCopyModal.jsx must not contain em dashes');
  });

  it('renders Save & Push to eBay for eligible Listed items and hides it on Sold, unlinked, and ended items', async () => {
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
      const {
        ListingCopyModal,
        isSaveAndPushEligible,
        executeSaveAndPushHandoff
      } = await vite.ssrLoadModule('/src/components/ListingCopyModal.jsx');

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

      const soldItem = {
        ...listedItem,
        id: 'item-sp-sold',
        status: 'Sold',
        listing_status: 'Sold'
      };

      const availableUnlinkedItem = {
        ...listedItem,
        id: 'item-sp-unlinked',
        status: 'Available',
        listing_status: '',
        ebay_listing_id: ''
      };

      const endedItem = {
        ...listedItem,
        id: 'item-sp-ended',
        status: 'Unsold',
        listing_status: 'Ended'
      };

      // Eligibility helper matrix
      assert.equal(isSaveAndPushEligible(listedItem, true), true);
      assert.equal(isSaveAndPushEligible(listedItem, false), false);
      assert.equal(isSaveAndPushEligible(soldItem, true), false);
      assert.equal(isSaveAndPushEligible(availableUnlinkedItem, true), false);
      assert.equal(isSaveAndPushEligible(endedItem, true), false);
      assert.equal(isSaveAndPushEligible(null, true), false);

      // SSR check: eligible Listed item renders button and preserves existing controls
      const listedHtml = renderToString(
        React.createElement(ListingCopyModal, {
          isOpen: true,
          item: listedItem,
          launchedFromEdit: true,
          onClose: () => {}
        })
      );
      const listedText = listedHtml.replace(/<!--\s*-->/g, '');
      assert.ok(listedText.includes('Save &amp; Push to eBay'), 'Expected visible Save & Push to eBay button on eligible Listed item');
      assert.ok(listedText.includes('Save Item'), 'Expected Save Item control preserved');
      assert.ok(listedText.includes('Back to Item Details'), 'Expected Back to Item Details control preserved');
      assert.ok(listedText.includes('Hide Details Form'), 'Expected Hide Details Form control preserved');
      assert.ok(listedText.includes('Copy Full HTML'), 'Expected Copy Full HTML control preserved');
      assert.ok(listedText.includes('Copy Insert Only'), 'Expected Copy Insert Only control preserved');

      // SSR check: Sold item hides Save & Push to eBay
      const soldHtml = renderToString(
        React.createElement(ListingCopyModal, {
          isOpen: true,
          item: soldItem,
          launchedFromEdit: true,
          onClose: () => {}
        })
      );
      assert.ok(!soldHtml.includes('Save &amp; Push to eBay'), 'Sold item must not render Save & Push to eBay');

      // SSR check: Unlinked Available item hides Save & Push to eBay
      const unlinkedHtml = renderToString(
        React.createElement(ListingCopyModal, {
          isOpen: true,
          item: availableUnlinkedItem,
          launchedFromEdit: true,
          onClose: () => {}
        })
      );
      assert.ok(!unlinkedHtml.includes('Save &amp; Push to eBay'), 'Unlinked item must not render Save & Push to eBay');

      // SSR check: Ended item hides Save & Push to eBay
      const endedHtml = renderToString(
        React.createElement(ListingCopyModal, {
          isOpen: true,
          item: endedItem,
          launchedFromEdit: true,
          onClose: () => {}
        })
      );
      assert.ok(!endedHtml.includes('Save &amp; Push to eBay'), 'Ended item must not render Save & Push to eBay');

      // Save-then-push handoff order check
      const events = [];
      let receivedItem = null;
      let receivedPatch = null;
      const savedRecord = {
        ...listedItem,
        attributes: { ebay_description: '<div>Freshly saved HTML</div>' }
      };

      const successRes = await executeSaveAndPushHandoff({
        saveItem: async () => {
          events.push('save:start');
          await new Promise(resolve => setTimeout(resolve, 10));
          events.push('save:done');
          return { ok: true, item: savedRecord };
        },
        buildPushPatch: () => {
          events.push('patch:build');
          return { title: 'Updated Title', description_html: '<div>Freshly saved HTML</div>' };
        },
        onOpenPushPreview: (itemArg, patchArg) => {
          events.push('preview:open');
          receivedItem = itemArg;
          receivedPatch = patchArg;
        }
      });

      assert.equal(successRes.ok, true);
      assert.equal(successRes.stage, 'preview');
      assert.deepEqual(events, ['save:start', 'save:done', 'patch:build', 'preview:open']);
      assert.deepEqual(receivedItem, savedRecord);
      assert.equal(receivedPatch.description_html, '<div>Freshly saved HTML</div>');

      // Abort-on-save-failure check (returned ok: false)
      let previewOpenedOnFailure = false;
      const failRes = await executeSaveAndPushHandoff({
        saveItem: async () => ({ ok: false, error: 'Database write failed' }),
        buildPushPatch: () => ({ description_html: '<div>Should not push</div>' }),
        onOpenPushPreview: () => { previewOpenedOnFailure = true; }
      });

      assert.equal(failRes.ok, false);
      assert.equal(failRes.stage, 'save');
      assert.equal(failRes.error, 'Database write failed');
      assert.equal(previewOpenedOnFailure, false, 'Push preview must not open when save fails');

      // Abort-on-save-failure check (thrown error)
      let thrownErrorMsg = '';
      let previewOpenedOnThrow = false;
      const throwRes = await executeSaveAndPushHandoff({
        saveItem: async () => { throw new Error('Network offline'); },
        onOpenPushPreview: () => { previewOpenedOnThrow = true; },
        onSaveError: (msg) => { thrownErrorMsg = msg; }
      });

      assert.equal(throwRes.ok, false);
      assert.equal(throwRes.stage, 'save');
      assert.equal(thrownErrorMsg, 'Network offline');
      assert.equal(previewOpenedOnThrow, false, 'Push preview must not open when save throws');
    } finally {
      await vite.close();
    }
  });
});
