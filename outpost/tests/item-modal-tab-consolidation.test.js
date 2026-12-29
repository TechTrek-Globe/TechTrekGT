import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  ITEM_MODAL_TABS,
  DEFAULT_ITEM_MODAL_TAB,
  VALID_TAB_IDS,
  LEGACY_TAB_ALIASES,
  resolveItemModalTab,
  VINE_TOGGLE_GUIDE,
  isTrackingOn,
  sanitizeFixGuideForSettings
} from '../src/utils/itemModalTabs.js';
import { DEDUCTION_FIX_MAP } from '../src/utils/completenessFixMap.js';
import {
  resolveAttentionOpenTarget,
  isPartialItemStub,
  unwrapHydratedItemResponse
} from '../src/utils/attentionHelpers.js';
import { buildFormFromItem, buildItemPayloadFromForm } from '../src/utils/itemFormMapper.js';
import { getItemFloorMetrics } from '../src/utils/pricingMetrics.js';
import { fmtCurrency } from '../src/utils/formulaPreview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

describe('Item Edit Modal tab registry and legacy alias resolution', () => {
  it('defines the consolidated 5 + conditional Vine tab order', () => {
    assert.deepEqual(
      ITEM_MODAL_TABS.map(t => t.id),
      ['details', 'pricing', 'readiness', 'listing', 'activity', 'vine']
    );
    assert.equal(ITEM_MODAL_TABS[2].id, 'readiness');
    assert.equal(ITEM_MODAL_TABS[2].label, 'Readiness');
    assert.equal(DEFAULT_ITEM_MODAL_TAB, 'details');
  });

  it('resolves legacy tab aliases accurately for Unsold, Sold, and Vine states', () => {
    assert.deepEqual(resolveItemModalTab('financial', { isSold: false, isVine: false }), { tab: 'pricing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('financial', { isSold: true, isVine: false }), { tab: 'listing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('listing_pricing', { isSold: false, isVine: false }), { tab: 'pricing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('listing_pricing', { isSold: true, isVine: false }), { tab: 'listing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('comps', { isSold: false, isVine: false }), { tab: 'pricing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('performance', { isSold: false, isVine: false }), { tab: 'activity', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('history', { isSold: false, isVine: false }), { tab: 'activity', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('sale', { isSold: true, isVine: false }), { tab: 'listing', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('vinescout', { isSold: false, isVine: true }), { tab: 'vine', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('vinescout', { isSold: false, isVine: false }), { tab: 'details', redirectedFromVine: true });
    assert.deepEqual(resolveItemModalTab('vine', { isSold: false, isVine: false }), { tab: 'details', redirectedFromVine: true });
    assert.deepEqual(resolveItemModalTab('nonexistent_tab', { isSold: false, isVine: false }), { tab: 'details', redirectedFromVine: false });
    assert.deepEqual(resolveItemModalTab('', { isSold: false, isVine: false }), { tab: 'details', redirectedFromVine: false });
    assert.ok(Object.keys(LEGACY_TAB_ALIASES).includes('financial'));
  });

  it('sanitizes stale package and storage guided fixes when tracking is off', () => {
    const pkgGuide = { anchorId: 'fix-anchor-package-specs', tab: 'details' };
    const binGuide = { anchorId: 'fix-anchor-storage-location', tab: 'details' };
    const otherGuide = { anchorId: 'fix-anchor-ebay-title', tab: 'details' };

    assert.equal(isTrackingOn(null, 'track_shipping_package'), true);
    assert.equal(isTrackingOn({ track_shipping_package: 0 }, 'track_shipping_package'), false);
    assert.equal(sanitizeFixGuideForSettings(pkgGuide, { trackShippingPackage: false, trackStorageLocation: true }), null);
    assert.equal(sanitizeFixGuideForSettings(pkgGuide, { trackShippingPackage: true, trackStorageLocation: false }), pkgGuide);
    assert.equal(sanitizeFixGuideForSettings(binGuide, { trackShippingPackage: true, trackStorageLocation: false }), null);
    assert.equal(sanitizeFixGuideForSettings(binGuide, { trackShippingPackage: false, trackStorageLocation: true }), binGuide);
    assert.equal(sanitizeFixGuideForSettings(otherGuide, { trackShippingPackage: false, trackStorageLocation: false }), otherGuide);
  });
});

describe('DEDUCTION_FIX_MAP and Attention routing integrity', () => {
  it('maps every deduction to a valid consolidated tab and an existing DOM anchor', () => {
    const tabSourceFiles = {
      details: [
        'src/components/edit/EditTabDetails.jsx',
        'src/components/forms/DynamicItemFields.jsx'
      ],
      pricing: [
        'src/components/edit/EditTabFinancials.jsx',
        'src/components/edit/EditTabComps.jsx',
        'src/components/edit/AcquisitionCostCard.jsx'
      ],
      listing: [
        'src/components/edit/EditTabListing.jsx',
        'src/components/edit/EditTabFinancials.jsx',
        'src/components/edit/ListingCopySections.jsx'
      ]
    };

    const contentsByTab = {};
    for (const [tab, files] of Object.entries(tabSourceFiles)) {
      contentsByTab[tab] = files.map(rel => fs.readFileSync(path.join(outpostRoot, rel), 'utf8')).join('\n');
    }

    for (const [code, entry] of Object.entries(DEDUCTION_FIX_MAP)) {
      assert.ok(VALID_TAB_IDS.has(entry.tab), `Invalid tab "${entry.tab}" for deduction "${code}"`);
      assert.ok(entry.anchorId.startsWith('fix-anchor-'), `Invalid anchorId for "${code}"`);
      const haystack = contentsByTab[entry.tab] || '';
      assert.ok(
        haystack.includes(`data-fix-anchor="${entry.anchorId}"`),
        `Missing data-fix-anchor="${entry.anchorId}" under tab "${entry.tab}" for code "${code}"`
      );
    }
  });

  it('routes Attention rules cleanly to pricing, listing, readiness, or details', () => {
    assert.equal(resolveAttentionOpenTarget('price_above_market').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_below_market').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_below_floor').tab, 'listing');
    assert.equal(resolveAttentionOpenTarget('price_zero_or_missing').tab, 'listing');

    for (const rule of [
      'listed_without_ebay_id',
      'sold_outpost_active_ebay',
      'ebay_active_zero_qty',
      'outpost_listed_missing_on_ebay',
      'status_mismatch_sold_vs_active',
      'cross_list_fb_missing',
      'fb_listing_price_drift',
      'duplicate_ebay_listing'
    ]) {
      assert.equal(resolveAttentionOpenTarget(rule).tab, 'listing', `Expected listing tab for ${rule}`);
    }
  });
});

describe('Non-destructive data preservation round-trip', () => {
  it('preserves hidden storage/package fields and Vine metadata when toggled off', () => {
    const item = {
      id: 'item-preserve-1',
      sku: 'OP-260101-PR01',
      item_name: 'Preserve Test Item',
      status: 'Available',
      storage_location: 'Bin B-12',
      weight_oz: 24.5,
      pkg_length_in: 12,
      pkg_width_in: 9,
      pkg_height_in: 4,
      is_vinescout: 1,
      asin: 'B0TEST1234',
      order_id: '112-9999999-8888888',
      etv: 49.99,
      tax_cost: 12.5
    };

    const form = buildFormFromItem(item);
    const payloadSame = buildItemPayloadFromForm(form);
    assert.equal(payloadSame.storage_location, 'Bin B-12');
    assert.equal(payloadSame.weight_oz, 24.5);
    assert.equal(payloadSame.pkg_length_in, 12);
    assert.equal(payloadSame.pkg_width_in, 9);
    assert.equal(payloadSame.pkg_height_in, 4);

    // Toggle Vine OFF without touching ASIN/order_id/etv/tax_cost
    const payloadVineOff = buildItemPayloadFromForm({ ...form, is_vinescout: false });
    assert.equal(payloadVineOff.is_vinescout, false);
    assert.equal(payloadVineOff.asin, 'B0TEST1234');
    assert.equal(payloadVineOff.order_id, '112-9999999-8888888');
    assert.equal(payloadVineOff.etv, 49.99);
    assert.equal(payloadVineOff.tax_cost, 12.5);
  });
});

describe('Item Edit Modal SSR smoke matrix and em-dash guard', () => {
  it('renders Available, Sold, Vine, redirected Vine, hidden settings, and legacy aliases cleanly via SSR', async () => {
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
      const { EditTabNav } = await vite.ssrLoadModule('/src/components/edit/EditTabNav.jsx');

      const availItem = {
        id: 'item-ssr-avail',
        sku: 'OP-260101-AV01',
        item_name: 'Available Test Jersey',
        status: 'Available',
        platform: 'eBay',
        unit_price: 25,
        true_total_cost: 30,
        current_list_price: 75,
        est_shipping_cost: 6.95,
        storage_location: 'Bin Z-9',
        weight_oz: 16
      };

      const availHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: availItem,
        onClose: () => {},
        onOpenCopyModal: () => {},
        initialTab: 'details'
      }));
      assert.ok(availHtml.includes('data-testid="edit-modal-summary-bar"'));
      assert.ok(availHtml.includes('Details'));
      assert.ok(availHtml.includes('Pricing &amp; Profit'));
      assert.ok(availHtml.includes('Readiness'));
      assert.ok(availHtml.includes('Listing'));
      assert.ok(availHtml.includes('Activity'));
      assert.equal((availHtml.match(/role="tab"/g) || []).length, 5);
      // Single Save to Outpost footer CTA (no Open Listing Workspace button)
      assert.equal((availHtml.match(/Save to Outpost/g) || []).length >= 1, true);
      assert.equal(availHtml.includes('Open Listing Workspace'), false);
      assert.equal(availHtml.includes('Push to eBay'), false);

      // Sold item: Sale label, zero Push CTA
      const soldHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: { ...availItem, id: 'item-ssr-sold', status: 'Sold', ebay_listing_id: '336679216292' },
        onClose: () => {},
        initialTab: 'financial'
      }));
      assert.ok(soldHtml.includes('Sale'));
      assert.equal(soldHtml.includes('Open Listing Workspace'), false);
      assert.equal(soldHtml.includes('Push to eBay'), false);

      // Vine item: 6 tabs
      const vineNavHtml = renderToString(React.createElement(EditTabNav, {
        activeTab: 'vine',
        setActiveTab: () => {},
        form: { status: 'Available', is_vinescout: true },
        isVine: true
      }));
      assert.equal((vineNavHtml.match(/role="tab"/g) || []).length, 6);
      assert.ok(vineNavHtml.includes('Vine'));

      // Non-Vine deep-link to vinescout redirects to Details with VINE_TOGGLE_GUIDE
      const redirectHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: { ...availItem, id: 'item-ssr-novine', is_vinescout: 0 },
        onClose: () => {},
        initialTab: 'vinescout'
      }));
      assert.ok(redirectHtml.includes(VINE_TOGGLE_GUIDE.title));

      // Conditional settings OFF omit Package Dimensions and Bin / Storage
      const hiddenHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: availItem,
        onClose: () => {},
        initialTab: 'details',
        syncSettings: { track_shipping_package: 0, track_storage_location: 0 }
      }));
      assert.equal(hiddenHtml.includes('Package Dimensions'), false);
      assert.equal(hiddenHtml.includes('Bin / Storage'), false);
      assert.equal(hiddenHtml.includes('Bin: Bin Z-9'), false);

      // Legacy aliases mount cleanly
      for (const legacyTab of ['financial', 'comps', 'performance', 'history', 'listing_pricing']) {
        const html = renderToString(React.createElement(EditItemModal, {
          isOpen: true,
          item: availItem,
          onClose: () => {},
          initialTab: legacyTab
        }));
        assert.ok(html.length > 500, `Expected non-empty SSR render for legacy tab ${legacyTab}`);
      }
    } finally {
      await vite.close();
    }
  });

  it('contains zero em dashes across all new and edited consolidation files', () => {
    const files = [
      'src/utils/itemModalTabs.js',
      'src/utils/itemSummaryMetrics.js',
      'src/utils/completenessFixMap.js',
      'src/utils/attentionHelpers.js',
      'src/components/EditItemModal.jsx',
      'src/components/edit/EditModalHeader.jsx',
      'src/components/edit/EditModalSummaryBar.jsx',
      'src/components/edit/EditModalFooter.jsx',
      'src/components/edit/EditTabNav.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/edit/EditTabComps.jsx',
      'src/components/edit/EditTabPerformance.jsx',
      'src/components/edit/EditTabVineScout.jsx',
      'src/components/edit/AcquisitionCostCard.jsx',
      'src/components/edit/ListingCopySections.jsx',
      'src/components/forms/DynamicItemFields.jsx',
      'src/components/InventoryHubView.jsx',
      'src/components/SalesLogView.jsx',
      'tests/item-modal-tab-consolidation.test.js'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(text.includes('\u2014'), false, `Em dash found in ${rel}`);
    }
  });
});

function createHookOrderHarness(React) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals && 'H' in internals, 'Expected React 19 dispatcher slot H');

  const states = [];
  const refs = [];
  const memos = [];
  let baselineSignature = null;
  let currentHookIndex = 0;
  let currentSignature = [];
  let renderCount = 0;

  const recordHook = (type) => {
    const idx = currentHookIndex++;
    currentSignature.push(type);
    return idx;
  };

  const dispatcher = {
    useState(init) {
      const idx = recordHook('useState');
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useReducer(reducer, init, initAction) {
      const idx = recordHook('useReducer');
      if (!(idx in states)) {
        states[idx] = initAction ? initAction(init) : init;
      }
      const dispatch = (action) => {
        states[idx] = reducer(states[idx], action);
      };
      return [states[idx], dispatch];
    },
    useRef(init) {
      const idx = recordHook('useRef');
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useMemo(factory, deps) {
      const idx = recordHook('useMemo');
      const prev = memos[idx];
      const depsChanged = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (depsChanged) {
        memos[idx] = { value: factory(), deps };
      }
      return memos[idx].value;
    },
    useCallback(fn, deps) {
      const idx = recordHook('useCallback');
      const prev = memos[idx];
      const depsChanged = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (depsChanged) {
        memos[idx] = { value: fn, deps };
      }
      return memos[idx].value;
    },
    useEffect() {
      recordHook('useEffect');
    },
    useLayoutEffect() {
      recordHook('useLayoutEffect');
    },
    useContext(ctx) {
      recordHook('useContext');
      return ctx._currentValue;
    },
    useId() {
      const idx = recordHook('useId');
      return `:r${idx}:`;
    },
    useTransition() {
      recordHook('useTransition');
      return [false, (fn) => fn()];
    },
    useDeferredValue(value) {
      recordHook('useDeferredValue');
      return value;
    },
    useSyncExternalStore(_sub, getSnap) {
      recordHook('useSyncExternalStore');
      return getSnap();
    },
    useInsertionEffect() {
      recordHook('useInsertionEffect');
    },
    useImperativeHandle() {
      recordHook('useImperativeHandle');
    },
    useDebugValue() {}
  };

  return {
    render(component, props, label) {
      const prevDispatcher = internals.H;
      currentHookIndex = 0;
      currentSignature = [];
      let output;
      internals.H = dispatcher;
      try {
        output = component(props);
      } finally {
        internals.H = prevDispatcher;
      }
      renderCount += 1;
      if (baselineSignature === null) {
        baselineSignature = currentSignature.slice();
      } else {
        assert.equal(
          currentSignature.length,
          baselineSignature.length,
          `React Error #310 (${label}): expected ${baselineSignature.length} hooks on render #${renderCount}, got ${currentSignature.length}`
        );
        assert.deepEqual(
          currentSignature,
          baselineSignature,
          `Hook order mismatch (${label}) on render #${renderCount}`
        );
      }
      return { output, hookCount: currentSignature.length };
    },
    reset() {
      states.length = 0;
      refs.length = 0;
      memos.length = 0;
      baselineSignature = null;
      renderCount = 0;
    }
  };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

describe('React Error #310 hook-order regression guards', () => {
  it('places all hooks before early returns and uses explicit keys for EditTabFinancials', () => {
    const modalSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/EditItemModal.jsx'), 'utf8');
    const earlyReturnIdx = modalSrc.indexOf('if (!isOpen || !item) return null;');
    assert.ok(earlyReturnIdx !== -1, 'Expected early return guard in EditItemModal.jsx');
    const afterEarlyReturn = modalSrc.slice(earlyReturnIdx);
    const hookMatch = afterEarlyReturn.match(/\b(useState|useEffect|useMemo|useCallback|useRef|useReducer|useContext|useLayoutEffect|useId)\s*\(/);
    assert.equal(hookMatch, null, `Found hook call after early return in EditItemModal.jsx: ${hookMatch?.[0]}`);

    assert.ok(
      /<EditTabFinancials\s+key="pricing"\s+section="pricing"/.test(modalSrc),
      'Expected explicit key="pricing" on pricing EditTabFinancials instance'
    );
    assert.ok(
      /<EditTabListing\s+key="listing"/.test(modalSrc),
      'Expected explicit key="listing" on merged EditTabListing instance'
    );
  });

  it('maintains identical hook counts across open/close, tab transitions, Sold, and bundle-child states', async () => {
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
      const { EditItemModal } = await vite.ssrLoadModule('/src/components/EditItemModal.jsx');
      const { EditTabFinancials } = await vite.ssrLoadModule('/src/components/edit/EditTabFinancials.jsx');
      const { EditTabListing } = await vite.ssrLoadModule('/src/components/edit/EditTabListing.jsx');
      const { EditTabDetails } = await vite.ssrLoadModule('/src/components/edit/EditTabDetails.jsx');
      const { EditTabComps } = await vite.ssrLoadModule('/src/components/edit/EditTabComps.jsx');
      const { EditModalSummaryBar } = await vite.ssrLoadModule('/src/components/edit/EditModalSummaryBar.jsx');
      const { AcquisitionCostCard } = await vite.ssrLoadModule('/src/components/edit/AcquisitionCostCard.jsx');
      const { ListingCopySpecsCard, ListingWindowCard } = await vite.ssrLoadModule('/src/components/edit/ListingCopySections.jsx');

      const availItem = {
        id: 'item-hook-avail',
        sku: 'OP-261226-HK01',
        item_name: 'Hook Order Test Jersey',
        status: 'Available',
        platform: 'eBay',
        unit_price: 25,
        true_total_cost: 30,
        current_list_price: 75,
        est_shipping_cost: 6.95,
        storage_location: 'Bin H-1',
        weight_oz: 16,
        is_vinescout: 1,
        asin: 'B0HOOKTEST'
      };
      const soldItem = {
        ...availItem,
        id: 'item-hook-sold',
        status: 'Sold',
        listing_status: 'Sold',
        ebay_listing_id: '336679216299',
        gross_sale_price: 75,
        buyer_shipping_paid: 6.95,
        platform_fees_amt: 11.2,
        net_proceeds: 63.8,
        net_profit: 33.8
      };
      const bundleChildItem = {
        ...availItem,
        id: 'item-hook-bundle',
        bundle_parent: {
          id: 'item-hook-lead',
          item_name: 'Lead Bundle Item',
          status: 'Listed',
          ebay_listing_id: '336679216300',
          current_list_price: 150,
          true_total_cost: 40
        }
      };

      // 1. EditItemModal: closed -> open -> all tab transitions -> Sold -> bundle-child -> closed -> open
      const modalHarness = createHookOrderHarness(React);
      const baseModalProps = {
        isOpen: false,
        item: null,
        onClose: () => {},
        onUpdated: () => {},
        onOpenCopyModal: () => {},
        initialTab: 'details'
      };
      const closedRes = modalHarness.render(EditItemModal, baseModalProps, 'EditItemModal closed');
      assert.equal(closedRes.output, null);

      const openRes = modalHarness.render(EditItemModal, { ...baseModalProps, isOpen: true, item: availItem }, 'EditItemModal open details');
      assert.ok(openRes.output);

      const findTabSetter = (tree) => {
        const navs = findElements(tree, el => el.props && typeof el.props.setActiveTab === 'function' && 'activeTab' in el.props);
        assert.ok(navs.length >= 1, 'Expected EditTabNav with setActiveTab');
        return navs[0].props.setActiveTab;
      };

      const seenFinancialKeys = new Map();
      const transitionTabs = ['pricing', 'listing', 'details', 'readiness', 'activity', 'vine', 'pricing', 'listing'];
      let latestTree = openRes.output;
      for (const targetTab of transitionTabs) {
        const setTab = findTabSetter(latestTree);
        setTab(targetTab);
        const step = modalHarness.render(EditItemModal, { ...baseModalProps, isOpen: true, item: availItem }, `EditItemModal tab=${targetTab}`);
        latestTree = step.output;
        const finEls = findElements(latestTree, el => el.type === EditTabFinancials || el.type === EditTabListing);
        for (const el of finEls) {
          seenFinancialKeys.set(el.type === EditTabListing ? 'listing' : el.props.section, el.key);
        }
      }
      assert.equal(seenFinancialKeys.get('pricing'), 'pricing');
      assert.equal(seenFinancialKeys.get('listing'), 'listing');

      // Switch items while open: Sold & bundle-child
      for (const [label, nextItem] of [['sold', soldItem], ['bundle_child', bundleChildItem], ['avail', availItem]]) {
        for (const targetTab of ['pricing', 'listing', 'details']) {
          const setTab = findTabSetter(latestTree);
          setTab(targetTab);
          const step = modalHarness.render(EditItemModal, { ...baseModalProps, isOpen: true, item: nextItem }, `EditItemModal ${label} tab=${targetTab}`);
          latestTree = step.output;
        }
      }

      // Close and reopen
      const reclose = modalHarness.render(EditItemModal, baseModalProps, 'EditItemModal re-closed');
      assert.equal(reclose.output, null);
      const reopen = modalHarness.render(EditItemModal, { ...baseModalProps, isOpen: true, item: soldItem }, 'EditItemModal re-opened sold');
      assert.ok(reopen.output);

      // 2. EditTabFinancials: direct transitions across section, isSold, and bundle_parent
      const finHarness = createHookOrderHarness(React);
      const makeForm = (src) => ({
        ...src,
        current_list_price: String(src.current_list_price ?? ''),
        unit_price: String(src.unit_price ?? ''),
        true_total_cost: String(src.true_total_cost ?? ''),
        est_shipping_cost: String(src.est_shipping_cost ?? '6.95'),
        target_margin_pct: '20',
        platform_fee_pct: '13.6',
        platform_flat_fee: '0.40',
        buyer_shipping_cost: '0',
        ebay_promoted_rate: '0'
      });
      const finMatrix = [
        ['pricing avail', { section: 'pricing', item: availItem, form: makeForm(availItem) }],
        ['listing avail', { section: 'listing', item: availItem, form: makeForm(availItem) }],
        ['pricing sold', { section: 'pricing', item: soldItem, form: makeForm(soldItem) }],
        ['listing sold', { section: 'listing', item: soldItem, form: makeForm(soldItem) }],
        ['pricing bundle_child', { section: 'pricing', item: bundleChildItem, form: makeForm(bundleChildItem) }],
        ['listing bundle_child', { section: 'listing', item: bundleChildItem, form: makeForm(bundleChildItem) }],
        ['pricing avail again', { section: 'pricing', item: availItem, form: makeForm(availItem) }]
      ];
      for (const [label, override] of finMatrix) {
        finHarness.render(EditTabFinancials, {
          updateField: () => {},
          liveFees: { grossRevenue: 75, netProceeds: 58, netProfit: 28, marginPct: 0.37, roiPct: 0.93 },
          compsDraft: {},
          handleSaveComps: () => {},
          allPlatforms: ['eBay'],
          ...override
        }, `EditTabFinancials ${label}`);
      }

      // 3. Remaining edit tab/chrome components hook-order stability across prop changes
      const detailsHarness = createHookOrderHarness(React);
      detailsHarness.render(EditTabDetails, {
        form: makeForm(availItem),
        updateField: () => {},
        allCategories: ['Sports Memorabilia'],
        item: availItem,
        trackShippingPackage: true,
        trackStorageLocation: true
      }, 'EditTabDetails all on');
      detailsHarness.render(EditTabDetails, {
        form: makeForm(soldItem),
        updateField: () => {},
        allCategories: ['Sports Memorabilia'],
        item: soldItem,
        trackShippingPackage: false,
        trackStorageLocation: false,
        activeFixGuide: { anchorId: 'fix-anchor-auth-cert', code: 'missing_photos', tab: 'details', title: 'Test', instructions: 'Test' }
      }, 'EditTabDetails hidden + sold + fixGuide');

      const compsHarness = createHookOrderHarness(React);
      compsHarness.render(EditTabComps, {
        item: availItem,
        form: makeForm(availItem),
        compsDraft: { comp_1: '50.00', sold_comps: [], active_comps: [] },
        updateCompDraft: () => {},
        handleFetchLiveComps: () => {},
        handleSaveComps: () => {},
        snapshotData: null,
        onReloadSnapshots: async () => {}
      }, 'EditTabComps avail');
      compsHarness.render(EditTabComps, {
        item: soldItem,
        form: makeForm(soldItem),
        compsDraft: { comp_1: '75.00', comp_2: '80.00', sold_comps: [{ title: 'Comp A', price: 75 }], active_comps: [] },
        updateCompDraft: () => {},
        handleFetchLiveComps: () => {},
        handleSaveComps: () => {},
        snapshotData: { snapshots: [] },
        onReloadSnapshots: async () => {}
      }, 'EditTabComps sold');

      const summaryHarness = createHookOrderHarness(React);
      summaryHarness.render(EditModalSummaryBar, {
        form: makeForm(availItem),
        item: availItem,
        livePricing: { breakEvenFloor: 42, breakdown: { netProfit: 25, marginPct: 0.33 } },
        completeness: { score: 85 }
      }, 'EditModalSummaryBar avail');
      summaryHarness.render(EditModalSummaryBar, {
        form: makeForm(soldItem),
        item: soldItem,
        sale: { gross_sale_price: 75, net_proceeds: 63.8, net_profit: 33.8 },
        livePricing: { breakEvenFloor: 42, breakdown: { netProfit: 33.8, marginPct: 0.45 } },
        completeness: null
      }, 'EditModalSummaryBar sold');

      const acqHarness = createHookOrderHarness(React);
      acqHarness.render(AcquisitionCostCard, { form: makeForm(availItem), item: availItem, updateField: () => {} }, 'AcquisitionCostCard avail');
      acqHarness.render(AcquisitionCostCard, { form: makeForm(soldItem), item: soldItem, updateField: () => {}, showMemorabiliaSections: true }, 'AcquisitionCostCard sold');

      const copySpecsHarness = createHookOrderHarness(React);
      copySpecsHarness.render(ListingCopySpecsCard, { form: makeForm(availItem), updateField: () => {} }, 'ListingCopySpecsCard default');
      copySpecsHarness.render(ListingCopySpecsCard, {
        form: { ...makeForm(soldItem), specs: 'Brand: Test', compatibility: 'Make: Ford' },
        updateField: () => {},
        isAutomotive: true,
        activeFixGuide: { anchorId: 'fix-anchor-listing-specs', tab: 'listing', title: 'Specs', instructions: 'Fill specs' }
      }, 'ListingCopySpecsCard expanded');

      const windowHarness = createHookOrderHarness(React);
      windowHarness.render(ListingWindowCard, { form: makeForm(availItem), updateField: () => {} }, 'ListingWindowCard avail');
      windowHarness.render(ListingWindowCard, { form: makeForm(soldItem), updateField: () => {} }, 'ListingWindowCard sold');
    } finally {
      await vite.close();
    }
  });
});

describe('Attention Open deep-link hydration and FROM ATTENTION highlight matching', () => {
  it('identifies partial stubs and unwraps/normalizes wrapped and unwrapped getItem() payloads', () => {
    assert.equal(isPartialItemStub(null), true);
    assert.equal(isPartialItemStub({ id: 'item-1', sku: 'OP-260727-RPX6' }), true);
    assert.equal(isPartialItemStub({ id: 'item-1', sku: 'OP-260727-RPX6', status: 'Listed' }), false);
    assert.equal(isPartialItemStub({ id: 'item-1', item_name: 'Bill Ranford Puck' }), false);

    assert.equal(unwrapHydratedItemResponse(null), null);
    assert.equal(unwrapHydratedItemResponse({ success: true, item: null }), null);
    assert.equal(unwrapHydratedItemResponse({}), null);

    const rawRpx6 = {
      id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
      sku: 'OP-260727-RPX6',
      item_name: 'Bill Ranford Signed Oilers Logo Hockey Puck',
      status: 'Listed',
      current_list_price: 33.82,
      min_sell_price: 27.32,
      floor_price: null,
      true_total_cost: 15.0,
      unit_price: 12.0,
      est_shipping_cost: 6.95,
      ebay_listing_id: '336816268836',
      item_condition: 'Pre-Owned',
      authenticator: 'COJO Sport Collectibles',
      invoice_ref: 'PRISTINE-123',
      attributes: JSON.stringify({
        category_id: '27286',
        ebay_aspects_required: [],
        image_urls: ['https://i.ebayimg.com/images/g/rpx6/s-l1200.png'],
        inscription: 'SC 88, 90',
        cert_verified: true
      })
    };

    // Wrapped { item, sale, reconciliation }
    const wrapped = unwrapHydratedItemResponse({
      success: true,
      item: rawRpx6,
      sale: null,
      reconciliation: null
    });
    assert.equal(wrapped.id, rawRpx6.id);
    assert.equal(wrapped.status, 'Listed');
    assert.equal(wrapped.current_list_price, 33.82);
    assert.equal(wrapped.min_sell_price, 27.32);
    assert.equal(wrapped.ebay_listing_id, '336816268836');
    assert.equal(wrapped.image_url, 'https://i.ebayimg.com/images/g/rpx6/s-l1200.png');
    assert.equal(wrapped.item_condition, 'Pre-Owned');
    assert.equal(wrapped.condition, 'Pre-Owned');
    assert.equal(wrapped.inscription, 'SC 88, 90');
    assert.equal(wrapped.cert_verified, true);
    assert.equal(wrapped.is_amazon, false);
    assert.equal(wrapped.is_vinescout, false);
    assert.equal('sale' in wrapped, false);

    // Unwrapped raw item with Sold/Vine metadata
    const saleObj = { id: 'sale-1', gross_sale_price: 33.82, net_profit: 10.5 };
    const reconObj = { final_value_fee: 4.9 };
    const wrappedSold = unwrapHydratedItemResponse({
      item: { ...rawRpx6, status: 'Sold', invoice_ref: 'AMAZON-B0TEST1234', item_name: 'Override Title' },
      sale: saleObj,
      reconciliation: reconObj
    });
    assert.deepEqual(wrappedSold.sale, saleObj);
    assert.deepEqual(wrappedSold.reconciliation, reconObj);
    assert.equal(wrappedSold.is_amazon, true);
    assert.equal(wrappedSold.is_vinescout, true);

    const unwrapped = unwrapHydratedItemResponse({
      ...rawRpx6,
      image_url: 'https://i.ebayimg.com/images/g/direct/s-l1200.png',
      attributes: JSON.stringify({ image_url: 'https://i.ebayimg.com/images/g/attr/s-l1200.png', status: 'Draft' })
    });
    // DB column values take precedence over attributes JSON
    assert.equal(unwrapped.status, 'Listed');
    assert.equal(unwrapped.image_url, 'https://i.ebayimg.com/images/g/direct/s-l1200.png');
  });

  it('highlights strictly the failing missing_codes on listing_specifics_incomplete', () => {
    const rpx6Target = resolveAttentionOpenTarget('listing_specifics_incomplete', {
      item_id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
      sku: 'OP-260727-RPX6',
      missing_codes: ['photos_under_4']
    });
    assert.equal(rpx6Target.tab, 'readiness');
    assert.deepEqual(rpx6Target.highlightDeductionCodes, ['photos_under_4']);

    const deduped = resolveAttentionOpenTarget('listing_specifics_incomplete', {
      missing_codes: [' photos_under_4 ', '', null, 'photos_under_4', 'missing_condition']
    });
    assert.deepEqual(deduped.highlightDeductionCodes, ['photos_under_4', 'missing_condition']);

    assert.deepEqual(resolveAttentionOpenTarget('listing_specifics_incomplete', {}).highlightDeductionCodes, []);
    assert.deepEqual(resolveAttentionOpenTarget('listing_specifics_incomplete', { missing_codes: [] }).highlightDeductionCodes, []);
  });

  it('never mounts EditItemModal on a partial stub in InventoryHubView and supports stub-to-hydrated transition in EditItemModal', () => {
    const hubSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/InventoryHubView.jsx'), 'utf8');
    assert.equal(
      /setEditModalItem\(\s*\{\s*id\s*:/.test(hubSrc),
      false,
      'InventoryHubView must not open EditItemModal on a partial { id, sku } stub'
    );
    assert.ok(hubSrc.includes('unwrapHydratedItemResponse(res)'), 'Expected InventoryHubView to unwrap and normalize getItem() responses');
    assert.ok(hubSrc.includes('deepLinkReqIdRef'), 'Expected monotonic deepLinkReqIdRef guard in InventoryHubView');

    const modalSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/EditItemModal.jsx'), 'utf8');
    assert.ok(modalSrc.includes('isPartialItemStub(item)'), 'Expected EditItemModal to detect partial stubs');
    assert.ok(modalSrc.includes('lastItemWasStubRef'), 'Expected EditItemModal to track stub hydration transition');
    assert.ok(modalSrc.includes('becameHydrated'), 'Expected EditItemModal to re-hydrate when stub transitions to full item');
  });

  it('renders hydrated OP-260727-RPX6 summary metrics, Push to eBay CTA, and exact FROM ATTENTION highlight badge', async () => {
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
      const { EditTabReadiness } = await vite.ssrLoadModule('/src/components/edit/EditTabReadiness.jsx');

      const hydratedRpx6 = unwrapHydratedItemResponse({
        success: true,
        item: {
          id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
          sku: 'OP-260727-RPX6',
          item_name: 'Bill Ranford Signed Oilers Logo Hockey Puck',
          status: 'Listed',
          listing_status: 'Active',
          current_list_price: 33.82,
          min_sell_price: 27.32,
          floor_price: null,
          true_total_cost: 15.71,
          unit_price: 13.51,
          est_shipping_cost: 6.95,
          buyer_shipping_cost: 6.95,
          platform_fee_pct: 0.136,
          platform_flat_fee: 0.4,
          boost_pct: 0.02,
          ebay_promoted_rate: 2,
          target_margin_pct: 0.1,
          platform: 'eBay',
          ebay_listing_id: '336816268836',
          item_condition: 'Pre-Owned',
          authenticator: 'COJO Sport Collectibles',
          image_url: 'https://i.ebayimg.com/00/s/MTIwMFgxNjAw/z/vKUAAeSwsQBqul7E/$_57.PNG?set_id=880000500F',
          attributes: JSON.stringify({
            category_id: '27286',
            ebay_aspects_required: [],
            cert_verified: true
          })
        }
      });

      const expectedPricing = getItemFloorMetrics(hydratedRpx6);
      const modalHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: hydratedRpx6,
        initialTab: 'readiness',
        highlightDeductionCodes: ['photos_under_4'],
        onClose: () => {},
        onOpenCopyModal: () => {},
        onUpdated: () => {}
      }));

      const modalText = modalHtml.replace(/<!--[\s\S]*?-->/g, '');
      assert.ok(modalText.includes('>Listed<'), 'Expected Listed status pill');
      assert.ok(modalText.includes('Ready 6/6'), 'Expected Ready 6/6 pill');
      assert.ok(modalText.includes('$33.82'), 'Expected $33.82 asking price');
      assert.ok(modalText.includes(fmtCurrency(expectedPricing.landedCost)), 'Expected Inventory-matching COGS');
      assert.ok(modalText.includes(fmtCurrency(expectedPricing.breakEvenFloor)), 'Expected Inventory-matching Floor');
      assert.ok(modalText.includes(fmtCurrency(expectedPricing.breakdown.netProfit)), 'Expected Inventory-matching Net');
      assert.ok(modalText.includes('Save to Outpost'), 'Expected Save to Outpost footer CTA');
      assert.equal(modalText.includes('Open Listing Workspace'), false, 'Workspace modal launcher must be removed');
      assert.equal(modalText.includes('Publish to eBay'), false, 'Must not show Publish to eBay on linked Listed item');
      assert.equal(modalText.includes('Ready 5/6'), false, 'Must not show stale Ready 5/6 pill');

      // Re-hydration when a stub transitions to full record with same id
      const stubItem = { id: hydratedRpx6.id, sku: hydratedRpx6.sku };
      const stubHtml = renderToString(React.createElement(EditItemModal, {
        isOpen: true,
        item: stubItem,
        initialTab: 'readiness',
        highlightDeductionCodes: ['photos_under_4'],
        onClose: () => {},
        onUpdated: () => {}
      }));
      assert.ok(stubHtml.includes('Save to Outpost'), 'Stub renders Save to Outpost footer CTA');
      assert.equal(stubHtml.includes('Publish to eBay'), false, 'Stub must not show Publish to eBay');

      // Simulate React 19 stateful hook transition stub -> hydrated (running effects)
      const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
      const states = [];
      const refs = [];
      const memos = [];
      const effects = [];
      let hookIdx = 0;
      const dispatcher = {
        useState(init) {
          const i = hookIdx++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
        },
        useRef(init) {
          const i = hookIdx++;
          if (!(i in refs)) refs[i] = { current: init };
          return refs[i];
        },
        useMemo(fn, deps) {
          const i = hookIdx++;
          const prev = memos[i];
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
          if (changed) memos[i] = { value: fn(), deps };
          return memos[i].value;
        },
        useCallback(fn, deps) {
          const i = hookIdx++;
          const prev = memos[i];
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
          if (changed) memos[i] = { value: fn, deps };
          return memos[i].value;
        },
        useEffect(fn, deps) {
          const i = hookIdx++;
          const prev = effects[i];
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
          if (changed) effects[i] = { fn, deps, run: true };
        }
      };

      const runModalRender = (targetItem) => {
        const prev = internals.H;
        hookIdx = 0;
        let tree;
        internals.H = dispatcher;
        try {
          tree = EditItemModal({
            isOpen: true,
            item: targetItem,
            initialTab: 'readiness',
            highlightDeductionCodes: ['photos_under_4'],
            onClose: () => {},
            onOpenCopyModal: () => {},
            onUpdated: () => {}
          });
        } finally {
          internals.H = prev;
        }
        for (const eff of effects) {
          if (eff && eff.run) {
            eff.run = false;
            try { eff.fn(); } catch (_) {}
          }
        }
        return tree;
      };

      const origFetch = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ listings: [], comps: [] }) });
      try {
        runModalRender(stubItem);
        // Transition same id from partial stub -> full hydrated record
        runModalRender(hydratedRpx6);
        const rehydratedTree = runModalRender(hydratedRpx6);
        const footers = findElements(rehydratedTree, el => el.props && el.props.form && 'isDirty' in el.props && 'saving' in el.props);
        assert.ok(footers.length >= 1, 'Expected EditModalFooter element');
        const rehydratedForm = footers[0].props.form;
        assert.equal(rehydratedForm.status, 'Listed');
        assert.equal(rehydratedForm.current_list_price, '33.82');
        assert.equal(rehydratedForm.ebay_listing_id, '336816268836');
        assert.equal(rehydratedForm.item_condition, 'Pre-Owned');
      } finally {
        globalThis.fetch = origFetch;
      }

      // FROM ATTENTION highlights ONLY photos_under_4
      const sampleCompleteness = {
        score: 89,
        grade: 'Good',
        photo_count: 3,
        photo_source: 'ebay_snapshot',
        categories: [
          {
            key: 'photos',
            label: 'Photos',
            earned: 5,
            max: 15,
            deductions: [
              { code: 'photos_under_4', points: 10, message: '3 photo(s) recorded (at least 4 recommended).' }
            ]
          },
          {
            key: 'shipping_package',
            label: 'Shipping Package',
            earned: 6,
            max: 10,
            deductions: [
              { code: 'missing_weight_oz', points: 4, message: 'Add package weight (oz).' }
            ]
          },
          {
            key: 'authentication',
            label: 'Authentication',
            earned: 5,
            max: 10,
            deductions: [
              { code: 'coa_unconfirmed', points: 5, message: 'Confirm COJO paper COA visually.' }
            ]
          }
        ],
        ops_checklist: { storage_location_enabled: true, storage_location_set: false }
      };

      const readinessHtml = renderToString(React.createElement(EditTabReadiness, {
        completeness: sampleCompleteness,
        highlightDeductionCodes: ['photos_under_4'],
        onFixDeduction: () => {},
        onSwitchTab: () => {},
        onRefreshCompleteness: () => {}
      }));
      const fromAttentionMatches = readinessHtml.match(/From Attention/g) || [];
      assert.equal(fromAttentionMatches.length, 1, 'Expected exactly one From Attention badge');
      const photoBlockIdx = readinessHtml.indexOf('data-deduction-code="photos_under_4"');
      const nextBlockIdx = readinessHtml.indexOf('data-deduction-code="coa_unconfirmed"');
      assert.ok(photoBlockIdx !== -1 && nextBlockIdx !== -1);
      assert.ok(readinessHtml.slice(photoBlockIdx, nextBlockIdx).includes('From Attention'));
      assert.equal(readinessHtml.slice(nextBlockIdx).includes('From Attention'), false);
    } finally {
      await vite.close();
    }
  });
});
