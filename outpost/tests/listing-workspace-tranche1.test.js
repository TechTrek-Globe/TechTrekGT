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
      configFile: false,
      plugins: [react()],
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false },
      resolve: { dedupe: ['react', 'react-dom'] },
      ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react'] },
      optimizeDeps: { noDiscovery: true, include: [] }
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

  it('resets view state to INITIAL_WORKSPACE_STATE on close and reopen of the same item', async () => {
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
      const {
        ListingCopyModal,
        INITIAL_WORKSPACE_STATE,
        resolveListingWorkspaceSession
      } = await vite.ssrLoadModule('/src/components/ListingCopyModal.jsx');

      const sampleItem = {
        id: 'item-reopen-rpx6',
        sku: 'OP-260727-RPX6',
        item_name: 'Bill Ranford Signed Hockey Card COJO',
        status: 'Listed',
        ebay_listing_id: '336679216292',
        current_list_price: 33.82
      };

      // Pure helper transition checks: open -> same item update -> close (item=null) -> reopen
      const open1 = resolveListingWorkspaceSession({ itemId: null, isOpen: false }, true, sampleItem);
      assert.equal(open1.isNewSession, true);
      assert.deepEqual(open1.nextSession, { itemId: sampleItem.id, isOpen: true });

      const inSessionUpdate = resolveListingWorkspaceSession(open1.nextSession, true, { ...sampleItem, notes: 'saved' });
      assert.equal(inSessionUpdate.isNewSession, false);
      assert.equal(inSessionUpdate.shouldInitialize, true);

      const closeNull = resolveListingWorkspaceSession(open1.nextSession, false, null);
      assert.equal(closeNull.shouldInitialize, false);
      assert.deepEqual(closeNull.nextSession, { itemId: null, isOpen: false });

      const reopenAfterNull = resolveListingWorkspaceSession(closeNull.nextSession, true, sampleItem);
      assert.equal(reopenAfterNull.isNewSession, true);

      const closeRetainedItem = resolveListingWorkspaceSession(reopenAfterNull.nextSession, false, sampleItem);
      assert.equal(closeRetainedItem.shouldInitialize, false);
      assert.deepEqual(closeRetainedItem.nextSession, { itemId: null, isOpen: false });

      const reopenAfterRetained = resolveListingWorkspaceSession(closeRetainedItem.nextSession, true, sampleItem);
      assert.equal(reopenAfterRetained.isNewSession, true);

      // Stateful hook-lifecycle simulation driving real ListingCopyModal mount -> mutate -> close -> reopen
      const findElements = (node, pred, out = []) => {
        if (!node || typeof node !== 'object') return out;
        if (Array.isArray(node)) {
          for (const child of node) findElements(child, pred, out);
          return out;
        }
        if (pred(node)) out.push(node);
        if (node.props?.children) findElements(node.props.children, pred, out);
        return out;
      };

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

      const renderCycle = (props) => {
        const prev = internals.H;
        hookIdx = 0;
        let tree;
        internals.H = dispatcher;
        try {
          tree = ListingCopyModal({
            onClose: () => {},
            onBackToItemDetails: () => {},
            ...props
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
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ listings: [] }) });
      try {
        // 1. Open modal -> defaults match INITIAL_WORKSPACE_STATE (hooks 0: platform, 1: format, 3: showEditor)
        let tree = renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: false });
        assert.ok(tree, 'Modal should render when open');
        assert.equal(states[0], INITIAL_WORKSPACE_STATE.platform);
        assert.equal(states[1], INITIAL_WORKSPACE_STATE.format);
        assert.equal(states[3], INITIAL_WORKSPACE_STATE.showEditor);

        // 2. Mutate view state like user repro: Plain Text preview, Facebook channel, collapse details form
        const previewPanes = findElements(tree, el => el.props && typeof el.props.setFormat === 'function' && 'format' in el.props);
        assert.ok(previewPanes.length >= 1, 'Expected ListingPreviewPane with setFormat prop');
        previewPanes[0].props.setFormat('text');

        const fbButtons = findElements(tree, el => el.type === 'button' && JSON.stringify(el.props?.children || '').includes('Facebook'));
        assert.ok(fbButtons.length >= 1, 'Expected Facebook channel tab button');
        fbButtons[0].props.onClick();

        const toggleButtons = findElements(tree, el => el.type === 'button' && JSON.stringify(el.props?.children || '').includes('Hide Details Form'));
        assert.ok(toggleButtons.length >= 1, 'Expected Hide Details Form toggle button');
        toggleButtons[0].props.onClick();

        tree = renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: false });
        assert.equal(states[0], 'facebook');
        assert.equal(states[1], 'text');
        assert.equal(states[3], false);

        // 3. In-session item prop update (e.g., Save Item) preserves active view state
        tree = renderCycle({ isOpen: true, item: { ...sampleItem, notes: 'updated while open' }, launchedFromEdit: false });
        assert.equal(states[0], 'facebook');
        assert.equal(states[1], 'text');
        assert.equal(states[3], false);

        // 4. Close modal (item cleared to null, matching InventoryHubView setCopyModalItem(null))
        const closedTree = renderCycle({ isOpen: false, item: null, launchedFromEdit: false });
        assert.equal(closedTree, null);

        // 5. Reopen same item from a different entry point (Details tab: launchedFromEdit=true)
        renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: true });
        tree = renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: true });
        assert.equal(states[0], INITIAL_WORKSPACE_STATE.platform, 'platform must reset to ebay on reopen');
        assert.equal(states[1], INITIAL_WORKSPACE_STATE.format, 'format must reset to html_preview on reopen');
        assert.equal(states[3], INITIAL_WORKSPACE_STATE.showEditor, 'showEditor must reset to true (expanded) on reopen');
        const expandedAfterReopen = findElements(tree, el => el.type === 'button' && JSON.stringify(el.props?.children || '').includes('Hide Details Form'));
        assert.ok(expandedAfterReopen.length >= 1, 'Details form must render expanded after reopen');

        // 6. Mutate again, close with item prop retained (isOpen=false, item=sampleItem), and reopen
        const paneAgain = findElements(tree, el => el.props && typeof el.props.setFormat === 'function' && 'format' in el.props);
        paneAgain[0].props.setFormat('text');
        const toggleAgain = findElements(tree, el => el.type === 'button' && JSON.stringify(el.props?.children || '').includes('Hide Details Form'));
        toggleAgain[0].props.onClick();
        const fbAgain = findElements(tree, el => el.type === 'button' && JSON.stringify(el.props?.children || '').includes('Facebook'));
        fbAgain[0].props.onClick();
        renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: true });
        renderCycle({ isOpen: false, item: sampleItem, launchedFromEdit: false });
        renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: false });
        renderCycle({ isOpen: true, item: sampleItem, launchedFromEdit: false });
        assert.equal(states[0], INITIAL_WORKSPACE_STATE.platform, 'platform must reset when reopened after isOpen=false with retained item');
        assert.equal(states[1], INITIAL_WORKSPACE_STATE.format, 'format must reset when reopened after isOpen=false with retained item');
        assert.equal(states[3], INITIAL_WORKSPACE_STATE.showEditor, 'showEditor must reset when reopened after isOpen=false with retained item');
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      await vite.close();
    }
  });
});
