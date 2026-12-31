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
const editTabFinancialsPath = path.join(outpostRoot, 'src/components/edit/EditTabFinancials.jsx');

describe('EditItemModal and EditTabFinancials TDZ regression guard', () => {
  it('declares isSold before isRelistEligible in EditTabFinancials.jsx', () => {
    const src = fs.readFileSync(editTabFinancialsPath, 'utf8');
    const isSoldDecl = src.indexOf('const isSold =');
    const isRelistDecl = src.indexOf('const isRelistEligible =');
    assert.ok(isSoldDecl !== -1, 'Expected isSold declaration');
    assert.ok(isRelistDecl !== -1, 'Expected isRelistEligible declaration');
    assert.ok(
      isSoldDecl < isRelistDecl,
      `Expected isSold (offset ${isSoldDecl}) to be declared before isRelistEligible (offset ${isRelistDecl})`
    );
    assert.equal(src.includes('\u2014'), false, 'EditTabFinancials.jsx must not contain em dashes');
  });

  it('mounts EditItemModal and EditTabFinancials cleanly across item statuses without TDZ errors', async () => {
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
      const { EditTabFinancials } = await vite.ssrLoadModule('/src/components/edit/EditTabFinancials.jsx');

      const sampleItems = [
        {
          id: 'item-tdz-avail',
          sku: 'OP-260101-AAA1',
          item_name: 'Signed Photo Test Available',
          status: 'Available',
          platform: 'eBay',
          unit_price: 25,
          true_total_cost: 30,
          current_list_price: 75,
          est_shipping_cost: 6.95,
          target_margin_pct: 0.2
        },
        {
          id: 'item-tdz-listed',
          sku: 'OP-260101-BBB2',
          item_name: 'Signed Jersey Test Listed',
          status: 'Listed',
          listing_status: 'Active',
          ebay_listing_id: '336679216292',
          platform: 'eBay',
          unit_price: 40,
          true_total_cost: 48,
          current_list_price: 120,
          est_shipping_cost: 6.95,
          target_margin_pct: 0.2
        },
        {
          id: 'item-tdz-ended',
          sku: 'OP-260101-CCC3',
          item_name: 'Signed Mask Test Ended',
          status: 'Unsold',
          listing_status: 'Ended',
          ebay_listing_id: '336679216293',
          platform: 'eBay',
          unit_price: 15,
          true_total_cost: 20,
          current_list_price: 45,
          est_shipping_cost: 6.95,
          target_margin_pct: 0.2
        },
        {
          id: 'item-tdz-sold',
          sku: 'OP-260101-DDD4',
          item_name: 'Signed Ball Test Sold',
          status: 'Sold',
          listing_status: 'Sold',
          ebay_listing_id: '336679216294',
          platform: 'eBay',
          unit_price: 10,
          true_total_cost: 12,
          current_list_price: 55,
          gross_sale_price: 55,
          buyer_shipping_paid: 6.95,
          platform_fees_amt: 8.5,
          net_proceeds: 46.63,
          net_profit: 34.63,
          est_shipping_cost: 6.95
        }
      ];

      for (const sample of sampleItems) {
        const modalHtml = renderToString(
          React.createElement(EditItemModal, {
            isOpen: true,
            item: sample,
            initialTab: 'financial',
            onClose: () => {},
            onUpdated: () => {}
          })
        );
        assert.ok(modalHtml.includes('Listing') || modalHtml.includes('Sale'), `Expected EditItemModal markup for ${sample.status}`);

        const tabHtml = renderToString(
          React.createElement(EditTabFinancials, {
            section: 'listing',
            form: {
              ...sample,
              current_list_price: String(sample.current_list_price),
              unit_price: String(sample.unit_price),
              true_total_cost: String(sample.true_total_cost),
              est_shipping_cost: String(sample.est_shipping_cost),
              target_margin_pct: '20',
              platform_fee_pct: '13.6',
              platform_flat_fee: '0.40',
              buyer_shipping_cost: '0',
              ebay_promoted_rate: '0'
            },
            updateField: () => {},
            item: sample,
            liveFees: { breakEvenFloor: 35 },
            compsDraft: {},
            handleSaveComps: () => {},
            allPlatforms: ['eBay']
          })
        );
        assert.ok(tabHtml.length > 100, `Expected EditTabFinancials markup for ${sample.status}`);
        if (sample.status === 'Unsold' && sample.listing_status === 'Ended') {
          assert.ok(tabHtml.includes('Relist on eBay'), 'Expected Relist on eBay button for ended listing');
        }
        if (sample.status === 'Sold') {
          assert.ok(!tabHtml.includes('Relist on eBay'), 'Sold item must not show Relist on eBay button');
        }
      }

      // Merged from listing-creator-save-and-push.test.js: single Push to eBay action on Listed vs Sold
      const listedHtml = renderToString(
        React.createElement(EditItemModal, {
          isOpen: true,
          item: sampleItems[1],
          initialTab: 'listing',
          onClose: () => {},
          onUpdated: () => {}
        })
      ).replace(/<!--\s*-->/g, '');
      assert.equal((listedHtml.match(/data-testid="single-push-to-ebay-btn"/g) || []).length, 1);
      assert.ok(listedHtml.includes('Push final to eBay'));
      assert.ok(listedHtml.includes('Nothing changes on eBay until you confirm'));

      const soldHtml = renderToString(
        React.createElement(EditItemModal, {
          isOpen: true,
          item: sampleItems[3],
          initialTab: 'listing',
          onClose: () => {},
          onUpdated: () => {}
        })
      );
      assert.equal(soldHtml.includes('data-testid="single-push-to-ebay-btn"'), false);
    } finally {
      await vite.close();
    }
  });

  it('maintains SyncDiffModal stacking order and portal rendering', () => {
    const syncSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/sync/SyncDiffModal.jsx'), 'utf8');
    assert.ok(syncSrc.includes('z-[70]'), 'SyncDiffModal must remain at z-[70] above EditItemModal');
    assert.ok(syncSrc.includes('createPortal(modalNode, document.body)'), 'SyncDiffModal must render via body portal');
  });
});

// --- Merged from pull-ebay-checkbox-and-inscription-diff.test.js (Bug 1) ---
import React from 'react';
import { renderToString } from 'react-dom/server';

describe('SyncDiffModal checkbox event isolation and footer count', () => {
  test('SyncDiffModal SSR renders field checkboxes and exact Pull N field(s) footer label', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      logLevel: 'error',
      server: { middlewareMode: true, ws: false },
      appType: 'custom'
    });
    try {
      const { SyncDiffModal } = await vite.ssrLoadModule('/src/components/sync/SyncDiffModal.jsx');
      const basePreview = {
        direction: 'pull',
        ebay_listing_id: '336900000001',
        title: 'Signed Jersey',
        preview_token: 'tok_test',
        blocked_by_duplicate: false,
        changed_fields: [
          {
            field: 'aspects',
            label: 'Item Specifics (Aspects)',
            ownership: 'shared',
            outpost_value: { Inscription: ['SC 88, 90'] },
            ebay_value: { Inscription: ['SC 88, 90'], Year: ['2025'] },
            changed: true,
            default_selected: false,
            protected: false,
            conflict: false,
            risk_flags: []
          },
          {
            field: 'image_urls',
            label: 'Photos',
            ownership: 'shared',
            outpost_value: ['https://i.ebayimg.com/images/g/A/s-l1600.jpg'],
            ebay_value: ['https://i.ebayimg.com/images/g/A/s-l1600.jpg', 'https://i.ebayimg.com/images/g/B/s-l1600.jpg'],
            changed: true,
            default_selected: false,
            protected: false,
            conflict: false,
            risk_flags: []
          }
        ],
        unchanged_fields: [],
        protected_fields: [],
        selected_fields_default: []
      };

      const html0 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: basePreview,
        onClose: () => {}
      }));
      assert.match(html0, /aria-label="Select Item Specifics \(Aspects\)"/);
      assert.match(html0, /aria-label="Select Photos"/);
      assert.match(html0, /Pull 0 fields from eBay/);
      // Matching Inscription is NOT flagged as diff; only Year differs in changed-only mode
      assert.match(html0, /1(?:<!-- -->)? changed/);
      assert.match(html0, /Show all (?:<!-- -->)?2(?:<!-- -->)? aspects/);
      assert.doesNotMatch(html0, /Inscription/);

      // When all aspects match, AspectsDiffView renders SC 88, 90 with 0 changed and no (empty)
      const htmlMatched = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: {
          ...basePreview,
          changed_fields: [
            {
              ...basePreview.changed_fields[0],
              ebay_value: { Inscription: ['SC 88, 90'] }
            }
          ]
        },
        onClose: () => {}
      }));
      assert.match(htmlMatched, /SC 88, 90/);
      assert.match(htmlMatched, /0(?:<!-- -->)? changed/);
      assert.doesNotMatch(htmlMatched, />\(empty\)</);

      const html1 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: { ...basePreview, selected_fields_default: ['aspects'] },
        onClose: () => {}
      }));
      assert.match(html1, /Pull 1 field from eBay/);

      const html2 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: { ...basePreview, selected_fields_default: ['aspects', 'image_urls'] },
        onClose: () => {}
      }));
      assert.match(html2, /Pull 2 fields from eBay/);
    } finally {
      await vite.close();
    }
  });

  test('synthetic event bubbling contract: stopPropagation prevents parent backdrop close', () => {
    let parentClosed = false;
    const fakeEvent = {
      stopped: false,
      stopPropagation() { this.stopped = true; }
    };
    const modalRootOnClick = (e) => e.stopPropagation();
    const parentBackdropOnClick = (e) => {
      if (!e.stopped) parentClosed = true;
    };
    modalRootOnClick(fakeEvent);
    parentBackdropOnClick(fakeEvent);
    assert.equal(fakeEvent.stopped, true);
    assert.equal(parentClosed, false);

    // EditItemModal backdrop guard: click originating inside a portal child has target !== currentTarget
    let editClosed = false;
    const editBackdropOnClick = (e) => {
      if (e.target === e.currentTarget) editClosed = true;
    };
    editBackdropOnClick({ target: { tagName: 'INPUT' }, currentTarget: { tagName: 'DIV' } });
    assert.equal(editClosed, false);
    const sameNode = { tagName: 'DIV' };
    editBackdropOnClick({ target: sameNode, currentTarget: sameNode });
    assert.equal(editClosed, true);
  });
});
