import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { selectItemReadiness } from '../src/utils/canonicalMetrics.js';
import { PLAIN_ENGLISH_LABELS, PLAIN_ENGLISH_TOOLTIPS } from '../src/utils/plainEnglishCopy.js';
import {
  DEFAULT_ITEM_MODAL_TAB,
  FIX_ANCHOR_ALIASES,
  normalizeFixGuide,
  resolveInitialItemModalNav
} from '../src/utils/itemModalTabs.js';
import {
  TIMELINE_EVENT_TYPES,
  classifyTimelineEventType,
  isTimelineEntryUndoable,
  formatHistoricalVsCurrentBasis
} from '../src/utils/itemTimeline.js';
import { DEDUCTION_FIX_MAP } from '../src/utils/completenessFixMap.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

function readRel(rel) {
  return fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
}

describe('Outpost UI Redesign T2: Item Modal Redesign', () => {
  describe('Canonical Readiness selector (OP-261116-PG6L regression)', () => {
    it('returns non-contradictory verdict, badge, check count, and Fix now CTA for OP-261116-PG6L', () => {
      const completeness = {
        score: 89,
        grade: 'Good',
        score_label: 'Listing completeness',
        excluded_note: 'Excludes storage location.',
        photo_count: 2,
        photo_source: 'outpost_attributes',
        health_checks: { belowFloor: false },
        categories: [
          { key: 'title', label: 'eBay Title', earned: 15, max: 15, deductions: [] },
          { key: 'description', label: 'Description', earned: 10, max: 10, deductions: [] },
          { key: 'category_specifics', label: 'Category & Specifics', earned: 20, max: 20, deductions: [] },
          { key: 'condition', label: 'Condition', earned: 10, max: 10, deductions: [] },
          {
            key: 'photos',
            label: 'Photos',
            earned: 5,
            max: 15,
            deductions: [
              {
                code: 'photos_under_4',
                points: 10,
                message: '2 photo(s) recorded (at least 4 recommended).',
                fix: { tab: 'details', action: 'pull_image', anchor: 'fix-anchor-photos' }
              }
            ]
          },
          { key: 'authentication', label: 'Authentication', earned: 10, max: 10, deductions: [] },
          { key: 'shipping_package', label: 'Shipping Package', earned: 10, max: 10, deductions: [] },
          { key: 'pricing', label: 'Pricing', earned: 10, max: 10, deductions: [] }
        ]
      };

      const res = selectItemReadiness({ completeness, isSold: false });
      assert.equal(res.score, 89);
      assert.equal(res.grade, 'Good');
      assert.equal(res.verdict, 'Can Improve');
      assert.notEqual(res.verdict, 'Ready');
      assert.equal(res.passedChecks, 7);
      assert.equal(res.totalChecks, 8);
      assert.equal(res.blockerCount, 0);
      assert.equal(res.recommendedCount, 1);
      assert.equal(res.totalIssues, 1);
      assert.equal(res.badgeCount, 1);
      assert.equal(res.ctaLabel, 'Fix now');
      assert.equal(res.summaryPill, '89/100 - 1 fix');
      assert.equal(res.deductions[0].code, 'photos_under_4');
      assert.equal(res.deductions[0].severity, 'recommended');
    });

    it('returns Ready 100/100 with badge 0 when all checks pass, and Sold when sold', () => {
      const ready = selectItemReadiness({
        completeness: {
          score: 100,
          grade: 'Excellent',
          categories: [{ key: 'title', label: 'Title', earned: 15, max: 15, deductions: [] }]
        }
      });
      assert.equal(ready.verdict, 'Ready');
      assert.equal(ready.badgeCount, 0);
      assert.equal(ready.ctaLabel, null);
      assert.equal(ready.summaryPill, 'Ready 100/100');

      const sold = selectItemReadiness({ isSold: true });
      assert.equal(sold.isSold, true);
      assert.equal(sold.verdict, 'Sold');
      assert.equal(sold.badgeCount, 0);
      assert.equal(sold.score, null);
    });
  });

  describe('Default tab behavior, session memory, and T1 Fix now deep-link handoff', () => {
    it('opens Details on fresh session, honors lastVisitedTab, and lets explicit Fix now win', () => {
      assert.equal(DEFAULT_ITEM_MODAL_TAB, 'details');
      assert.deepEqual(
        resolveInitialItemModalNav({ initialTab: null, initialFixGuide: null, lastVisitedTab: null }),
        { tab: 'details', guide: null }
      );
      assert.deepEqual(
        resolveInitialItemModalNav({ initialTab: null, initialFixGuide: null, lastVisitedTab: 'pricing' }),
        { tab: 'pricing', guide: null }
      );
      assert.deepEqual(
        resolveInitialItemModalNav({ initialTab: null, initialFixGuide: null, lastVisitedTab: 'vine', isVine: false }),
        { tab: 'details', guide: null }
      );

      const photoFix = resolveInitialItemModalNav({
        initialTab: 'details',
        initialFixGuide: { anchor: 'item-photo-manager' },
        lastVisitedTab: 'activity'
      });
      assert.equal(photoFix.tab, 'details');
      assert.equal(photoFix.guide.anchorId, 'fix-anchor-photos');
      assert.equal(photoFix.guide.rawAnchorId, 'item-photo-manager');

      const priceFix = normalizeFixGuide({ anchor: 'fix-anchor-list-price' });
      assert.equal(priceFix.anchorId, 'fix-anchor-pricing-controls');
      assert.equal(FIX_ANCHOR_ALIASES['item-photo-manager'], 'fix-anchor-photos');
    });

    it('keeps InventoryHubView normal Edit/QuickEdit opening on default null tab', () => {
      const hub = readRel('src/components/InventoryHubView.jsx');
      assert.ok(hub.includes('useState(null)'));
      assert.equal(hub.includes("setEditModalTab('financial')"), false);
      assert.ok(hub.includes('onOpenFixTarget='));
    });
  });

  describe('Plain-English copy and Activity timeline helpers', () => {
    it('defines plain-English labels and tooltips for FVF, ETV, and Pillars', () => {
      assert.equal(PLAIN_ENGLISH_LABELS.fvf, 'eBay fee');
      assert.equal(PLAIN_ENGLISH_LABELS.etv, 'Estimated Tax Value');
      assert.equal(PLAIN_ENGLISH_LABELS.pillarProfit, 'Profit Breakdown');
      assert.equal(PLAIN_ENGLISH_LABELS.pillarCost, 'Item Cost & Sourcing');
      assert.equal(PLAIN_ENGLISH_LABELS.pillarFloors, 'Break-Even & Target Margin');
      assert.ok(PLAIN_ENGLISH_TOOLTIPS.fvf.toLowerCase().includes('final value fee'));
      assert.ok(PLAIN_ENGLISH_TOOLTIPS.etv.toLowerCase().includes('vine'));
      assert.ok(PLAIN_ENGLISH_TOOLTIPS.pillarFloors.includes('computePricingFloors'));
    });

    it('classifies event types, scopes Undo strictly, and labels Historical vs Current basis', () => {
      assert.equal(classifyTimelineEventType({ entry_type: 'comp_snapshot' }), TIMELINE_EVENT_TYPES.PRICE_COMP);
      assert.equal(classifyTimelineEventType({ operation: 'push_to_ebay' }), TIMELINE_EVENT_TYPES.SYNC);
      assert.equal(classifyTimelineEventType({ operation: 'pull_ebay_analytics' }), TIMELINE_EVENT_TYPES.CHECKS);
      assert.equal(classifyTimelineEventType({ operation: 'sold_reconcile' }), TIMELINE_EVENT_TYPES.RECONCILE_SALE);
      assert.equal(classifyTimelineEventType({ operation: 'local_edit', changes: [{ field: 'notes' }] }), TIMELINE_EVENT_TYPES.LOCAL_EDIT);

      assert.equal(isTimelineEntryUndoable({
        entry_type: 'audit',
        operation: 'local_edit',
        reversible: true,
        needs_attention: false,
        already_undone: false,
        display_result: 'applied',
        changes: [{ field: 'notes', before: 'a', after: 'b' }]
      }), true);
      assert.equal(isTimelineEntryUndoable({
        entry_type: 'comp_snapshot',
        reversible: true,
        display_result: 'applied',
        changes: [{ field: 'x' }]
      }), false);
      assert.equal(isTimelineEntryUndoable({
        entry_type: 'audit',
        operation: 'pull_ebay_analytics',
        reversible: true,
        display_result: 'applied',
        changes: [{ field: 'x' }]
      }), false);
      assert.equal(isTimelineEntryUndoable({
        entry_type: 'audit',
        operation: 'local_edit',
        reversible: true,
        display_result: 'applied',
        changes: []
      }), false);

      const basis = formatHistoricalVsCurrentBasis({
        historicalPrice: 65,
        historicalFloor: 45.49,
        currentPrice: 65,
        currentFloor: 38.37
      });
      assert.equal(basis.floorDiffers, true);
      assert.equal(basis.priceDiffers, false);
      assert.equal(basis.historicalLabel, 'Historical');
      assert.equal(basis.currentLabel, 'Current');
    });
  });

  describe('SSR verification across Details, Pricing, Readiness, and Activity', () => {
    it('renders unified readiness, slim pricing handoff without duplicate price editor, and Historical vs Current timeline labels', async () => {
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
        const { EditTabHistory } = await vite.ssrLoadModule('/src/components/edit/EditTabHistory.jsx');

        const pg6lItem = {
          id: 'item-pg6l',
          sku: 'OP-261116-PG6L',
          item_name: 'Test Item PG6L',
          status: 'Listed',
          platform: 'eBay',
          unit_price: 20,
          true_total_cost: 22,
          current_list_price: 65,
          est_shipping_cost: 6.95,
          item_condition: 'Excellent',
          ebay_listing_id: '336900000001',
          attributes: JSON.stringify({
            ebay_title: 'Test Item PG6L Autographed Collectible Display Piece Certified Authentic',
            ebay_description: 'A'.repeat(240),
            category_id: '27286',
            ebay_aspects_required: [],
            ebay_aspects: { Brand: 'Topps', Sport: 'MLB', Team: 'Mariners', Player: 'Griffey', A: '1', B: '2', C: '3', D: '4' },
            image_urls: ['https://i.ebayimg.com/images/g/a/s-l1200.jpg', 'https://i.ebayimg.com/images/g/b/s-l1200.jpg'],
            weight_oz: 16,
            pkg_length_in: 12,
            pkg_width_in: 10,
            pkg_height_in: 4
          })
        };

        const readinessHtml = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: pg6lItem,
          initialTab: 'readiness',
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');
        assert.ok(readinessHtml.includes('data-testid="canonical-readiness-pill"'));
        assert.equal(readinessHtml.includes('Ready 6/6'), false);
        assert.ok(readinessHtml.includes('Can Improve'));
        assert.ok(readinessHtml.includes('Fix now'));

        const pricingHtml = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: pg6lItem,
          initialTab: 'pricing',
          onClose: () => {},
          onUpdated: () => {}
        })).replace(/<!--[\s\S]*?-->/g, '');
        assert.ok(pricingHtml.includes('data-testid="pricing-readonly-snapshot"'));
        assert.ok(pricingHtml.includes('data-testid="financials-suggested-snapshot"'));
        assert.equal(pricingHtml.includes('id="listing-current-price"'), false);
        assert.equal(pricingHtml.includes('Show Math'), false);
        assert.ok(pricingHtml.includes('eBay fee'));
        assert.ok(pricingHtml.includes('Break-Even Price'));
        assert.ok(pricingHtml.includes('Target Margin Price'));

        const detailsHtml = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: { ...pg6lItem, authenticator: 'JSA' },
          initialTab: 'details',
          onClose: () => {},
          onUpdated: () => {}
        }));
        assert.ok(detailsHtml.includes('id="item-photo-manager"'));
        assert.equal((detailsHtml.match(/data-collapsible-open=/g) || []).length, 6);

        const historyHtml = renderToString(React.createElement(EditTabHistory, {
          item: pg6lItem,
          currentPricing: { listPrice: 65, breakEvenFloor: 38.37 },
          initialEntries: [
            {
              id: 'comp_snap_1',
              entry_type: 'comp_snapshot',
              source: 'price_comp',
              source_label: 'Price/Comp',
              display_at: '2026-12-20T12:00:00Z',
              actor: 'system_job',
              title: 'Market comp snapshot',
              status: 'success',
              valid_count: 5,
              entries_count: 5,
              median_landed: 62,
              item_price_at_fetch: 65,
              item_floor_at_fetch: 45.49,
              reversible: false
            }
          ],
          initialSourceCounts: { all: 1, activity: 0, sync_audit: 0, price_comp: 1 }
        })).replace(/<!--[\s\S]*?-->/g, '');
        assert.ok(historyHtml.includes('aria-label="Filter by event type"'));
        assert.ok(historyHtml.includes('Historical Price / Floor'));
        assert.ok(historyHtml.includes('$45.49'));
        assert.ok(historyHtml.includes('Current:'));
        assert.ok(historyHtml.includes('$38.37'));
        assert.equal(historyHtml.includes('data-testid="timeline-undo-btn"'), false);
      } finally {
        await vite.close();
      }
    });
  });

  describe('Bloat removal, anchor completeness, and em-dash guard', () => {
    it('removes dead Show Math state and ensures every T2 file has zero em dashes', () => {
      const fin = readRel('src/components/edit/EditTabFinancials.jsx');
      assert.equal(fin.includes('showFormulas'), false);
      assert.equal(fin.includes('Show Math'), false);
      assert.equal(fin.includes('handleApplySuggestedOrTarget'), false);

      const details = readRel('src/components/edit/EditTabDetails.jsx');
      const dyn = readRel('src/components/forms/DynamicItemFields.jsx');
      for (const [code, entry] of Object.entries(DEDUCTION_FIX_MAP)) {
        if (entry.tab === 'details') {
          assert.ok(
            details.includes(`data-fix-anchor="${entry.anchorId}"`)
              || details.includes(`fixAnchor="${entry.anchorId}"`)
              || details.includes(`fixAnchor={trackShippingPackage ? '${entry.anchorId}'`)
              || dyn.includes(`data-fix-anchor="${entry.anchorId}"`),
            `Missing details anchor "${entry.anchorId}" for "${code}"`
          );
        }
      }

      const files = [
        'src/utils/canonicalMetrics.js',
        'src/utils/plainEnglishCopy.js',
        'src/utils/itemModalTabs.js',
        'src/utils/itemTimeline.js',
        'src/components/edit/CollapsibleSection.jsx',
        'src/components/EditItemModal.jsx',
        'src/components/InventoryHubView.jsx',
        'src/components/edit/EditModalHeader.jsx',
        'src/components/edit/EditModalSummaryBar.jsx',
        'src/components/edit/EditTabNav.jsx',
        'src/components/edit/EditTabDetails.jsx',
        'src/components/forms/DynamicItemFields.jsx',
        'src/components/edit/EditTabFinancials.jsx',
        'src/components/edit/AcquisitionCostCard.jsx',
        'src/components/edit/EditTabReadiness.jsx',
        'src/components/comps/CompletenessBreakdownCard.jsx',
        'src/components/edit/EditTabPerformance.jsx',
        'src/components/edit/EditTabHistory.jsx',
        'tests/item-modal-tab-consolidation.test.js',
        'tests/outpost-ui-redesign-t2.test.js'
      ];
      for (const rel of files) {
        assert.equal(readRel(rel).includes('\u2014'), false, `Em dash found in ${rel}`);
      }
    });
  });
});
