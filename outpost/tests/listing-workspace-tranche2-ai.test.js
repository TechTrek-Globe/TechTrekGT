import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import {
  AI_SCOPE_IDS,
  AI_SCOPE_ORDER,
  AI_SCOPES,
  enforceAiScopeFields,
  buildScopeDiffEntries,
  applyScopedProposalToState,
  applyChannelTitlePick,
  buildWorkspaceDirtySnapshot
} from '../src/utils/aiScopes.js';
import { generateEbayCopy } from '../src/utils/listingCopyGenerator.js';
import {
  generateScopedAiListing,
  onRequestPost as generateEbayDetailsHandler
} from '../functions/api/ai/generate-ebay-details.js';
import { buildPushPreview } from '../functions/utils/syncPreview.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

function readOutpostFile(relPath) {
  return fs.readFileSync(path.join(outpostRoot, relPath), 'utf8');
}

const RPX6_ITEM = {
  id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
  sku: 'OP-260727-RPX6',
  item_name: 'Bill Ranford Signed Hockey Card COJO',
  brand: 'Upper Deck',
  category: 'Sports Trading Cards',
  item_condition: 'Like New',
  condition_notes: 'Original condition subheader.',
  status: 'Listed',
  listing_status: 'active',
  ebay_listing_id: '336679216292',
  ebay_offer_id: 'offer-rpx6-1',
  ebay_inventory_sku: 'OP-260727-RPX6',
  current_list_price: 33.82,
  quantity: 1,
  buyer_shipping_cost: 0,
  est_shipping_cost: 4.5,
  image_url: 'https://i.ebayimg.com/images/g/rpx6img/s-l1600.jpg',
  attributes: JSON.stringify({
    category_id: '27286',
    color: 'Black',
    inscription: 'SC 88, 90',
    ebay_aspects: {
      Sport: ['Ice Hockey'],
      Player: ['Bill Ranford'],
      Autographed: ['Yes']
    },
    ebay_aspects_required: [],
    condition_subheader: 'Original condition subheader.',
    features: 'Original feature line 1\nOriginal feature line 2',
    specs: 'Sport: Ice Hockey\nPlayer: Bill Ranford',
    compatibility: ''
  })
};

describe('Tranche 2: Listing Workspace AI unification and scope isolation', () => {
  test('source files contain zero em dashes and remove duplicate Gemini AI Listing Enhancer card', () => {
    const files = [
      'src/utils/aiScopes.js',
      'src/components/listing/WorkspaceAiPanel.jsx',
      'src/components/ListingCopyModal.jsx',
      'src/components/listing/ListingDetailsForm.jsx',
      'src/components/listing/EbayTitleBuilder.jsx',
      'src/components/listing/FacebookListingPanel.jsx',
      'src/components/listing/PlatformQuickCopyPanels.jsx',
      'src/utils/auctionApi.js',
      'functions/api/ai/generate-ebay-details.js'
    ];

    for (const rel of files) {
      const content = readOutpostFile(rel);
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain literal em dashes`);
    }

    const modalSrc = readOutpostFile('src/components/ListingCopyModal.jsx');
    assert.equal(modalSrc.includes('Gemini AI Listing Enhancer'), false, 'Duplicate Gemini AI Listing Enhancer card must be removed');
    assert.equal(modalSrc.includes('Auto-Generate AI Description'), false, 'Old eBay tab Auto-Generate button must be removed');
    assert.equal(modalSrc.includes('AI Optimize ${activePlatformRules.name} JSON'), false, 'Old direct AI Optimize button must be converted to shortcut');
    assert.ok(modalSrc.includes('Regenerate with AI'), 'Header must expose single Regenerate with AI control');

    const detailsSrc = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    assert.equal(detailsSrc.includes('AI Condition &amp; Details'), false, 'Old direct AI Condition & Details button must be converted');
    assert.ok(detailsSrc.includes("onOpenAiScope('description_only')"), 'Shortcut must preselect description_only');
  });

  test('server-side description_only enforcement strips title, price, specs, aspects, quantity, shipping, photos', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              condition_subheader: 'Clean signed card - sharp corners. Lot #12862710',
              features: [
                '- Crisp silver autograph \u2014 great eye appeal',
                'COJO authenticated piece'
              ],
              description: 'Hand-signed Bill Ranford card \u2014 stored smoke-free. Inventory tracked: Lot #999.',
              title: 'HACKED TITLE THAT MUST BE IGNORED',
              price: 999.99,
              specs: { Brand: 'Fake Brand' },
              aspects: { Brand: ['Fake Brand'] },
              quantity: 5,
              shipping_cost: 0,
              photos: ['https://evil.test/photo.jpg']
            })
          }]
        }
      }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    try {
      const mockEnv = { JWT_SECRET: 'test-secret', GEMINI_API_KEY: 'test-key' };
      const token = await createToken({ userId: 'usr-123', tv: 1 }, mockEnv.JWT_SECRET);
      const req = new Request('http://localhost:3001/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `auth_token=${token}`
        },
        body: JSON.stringify({
          scope: AI_SCOPE_IDS.DESCRIPTION_ONLY,
          mode: 'scoped_regenerate',
          title: RPX6_ITEM.item_name,
          notes: RPX6_ITEM.condition_notes
        })
      });

      const res = await generateEbayDetailsHandler({ request: req, env: mockEnv });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.success, true);
      assert.equal(body.scope, 'description_only');
      assert.deepEqual(body.allowed_fields, ['condition_subheader', 'features', 'description']);
      assert.deepEqual(Object.keys(body.proposed).sort(), ['condition_subheader', 'description', 'features']);

      // Out-of-scope fields must be stripped and reported
      for (const forbidden of ['title', 'price', 'specs', 'aspects', 'quantity', 'shipping_cost', 'photos']) {
        assert.equal(Object.prototype.hasOwnProperty.call(body.proposed, forbidden), false, `proposed must not contain ${forbidden}`);
        assert.ok(body.ignored_out_of_scope_fields.includes(forbidden), `ignored_out_of_scope_fields must report ${forbidden}`);
      }

      // Em dashes and internal tracking notes must be stripped
      assert.equal(body.proposed.condition_subheader.includes('12862710'), false);
      assert.equal(body.proposed.features.includes('\u2014'), false);
      assert.equal(body.proposed.description.includes('\u2014'), false);
      assert.equal(body.proposed.description.includes('Lot #999'), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('server-side listing_copy, title_suggestions, full_optimize, and invalid scope enforcement', async () => {
    const originalFetch = globalThis.fetch;
    const mockEnv = { JWT_SECRET: 'test-secret', GEMINI_API_KEY: 'test-key' };

    try {
      // Invalid scope returns 400
      const token = await createToken({ userId: 'usr-123', tv: 1 }, mockEnv.JWT_SECRET);
      const badReq = new Request('http://localhost:3001/api/ai/generate-ebay-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `auth_token=${token}` },
        body: JSON.stringify({ scope: 'unknown_scope', title: 'Test Item' })
      });
      const badRes = await generateEbayDetailsHandler({ request: badReq, env: mockEnv });
      assert.equal(badRes.status, 400);

      // listing_copy allows specs + compatibility, strips title/price/aspects
      globalThis.fetch = async () => new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                condition_subheader: 'Updated subheader',
                features: ['Bullet A'],
                description: 'Updated body',
                specs: { Brand: 'Upper Deck', Sport: 'Ice Hockey' },
                compatibility: 'Model A: 2020-2024',
                title: 'IGNORED TITLE',
                price: 500,
                aspects: { Brand: ['Bad'] }
              })
            }]
          }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const copyRes = await generateScopedAiListing(mockEnv, { title: RPX6_ITEM.item_name }, AI_SCOPE_IDS.LISTING_COPY);
      assert.deepEqual(Object.keys(copyRes.proposed).sort(), ['compatibility', 'condition_subheader', 'description', 'features', 'specs']);
      assert.ok(copyRes.ignored_out_of_scope_fields.includes('title'));
      assert.ok(copyRes.ignored_out_of_scope_fields.includes('price'));
      assert.ok(copyRes.ignored_out_of_scope_fields.includes('aspects'));

      // title_suggestions returns per-channel titles <= 80 UTF-16 and strips description/price/specs
      globalThis.fetch = async () => new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                channel_titles: {
                  ebay: ['Bill Ranford Signed Hockey Card COJO Auth', 'Autographed Bill Ranford Card COJO'],
                  facebook: ['Bill Ranford Signed Card COJO'],
                  mercari: ['Bill Ranford Signed Card'],
                  whatnot: ['Bill Ranford Auto Card'],
                  reverb: ['Bill Ranford Signed Card Display'],
                  unknown_channel: ['Should Be Ignored']
                },
                description: 'IGNORED DESC',
                price: 123,
                specs: { A: 'B' }
              })
            }]
          }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const titleRes = await generateScopedAiListing(mockEnv, { title: RPX6_ITEM.item_name }, AI_SCOPE_IDS.TITLE_SUGGESTIONS);
      assert.deepEqual(Object.keys(titleRes.proposed), ['channel_titles']);
      for (const ch of ['ebay', 'facebook', 'mercari', 'whatnot', 'reverb']) {
        assert.ok(Array.isArray(titleRes.proposed.channel_titles[ch]));
        assert.ok(titleRes.proposed.channel_titles[ch].length >= 2, `Channel ${ch} should have >=2 suggestions via backfill`);
        for (const t of titleRes.proposed.channel_titles[ch]) {
          assert.ok(t.length <= 80, `Title for ${ch} must be <= 80 chars: ${t}`);
        }
      }
      assert.ok(titleRes.ignored_out_of_scope_fields.includes('description'));
      assert.ok(titleRes.ignored_out_of_scope_fields.includes('price'));
      assert.ok(titleRes.ignored_out_of_scope_fields.includes('channel_titles.unknown_channel'));

      // full_optimize preserves deterministic pricing_guidance and ignores injected price/quantity/photos/category_id
      globalThis.fetch = async () => new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                title: 'Bill Ranford Signed Hockey Card COJO Display',
                description_html: '<div style="color:#111111;"><p>Optimized copy</p></div>',
                price: 1.00,
                quantity: 99,
                photos: ['https://evil.test/x.jpg'],
                category_id: '999999'
              })
            }]
          }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const fullRes = await generateScopedAiListing(mockEnv, {
        title: RPX6_ITEM.item_name,
        platform: 'ebay',
        targetNet: 25
      }, AI_SCOPE_IDS.FULL_OPTIMIZE);
      assert.equal(fullRes.scope, 'full_optimize');
      assert.equal(fullRes.proposed.channel_title, 'Bill Ranford Signed Hockey Card COJO Display');
      assert.equal(Object.prototype.hasOwnProperty.call(fullRes.payload, 'price'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(fullRes.payload, 'quantity'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(fullRes.payload, 'photos'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(fullRes.payload, 'category_id'), false);
      assert.ok(fullRes.payload.pricing_guidance?.suggested_list_price > 25, 'Deterministic pricing_guidance must be preserved');
      assert.ok(fullRes.ignored_out_of_scope_fields.includes('price'));
      assert.ok(fullRes.ignored_out_of_scope_fields.includes('quantity'));
      assert.ok(fullRes.ignored_out_of_scope_fields.includes('photos'));
      assert.ok(fullRes.ignored_out_of_scope_fields.includes('category_id'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('diff preview apply/discard and OP-260727-RPX6 Description-only push diff isolation', async () => {
    const initialState = {
      title: RPX6_ITEM.item_name,
      brand: RPX6_ITEM.brand,
      productType: RPX6_ITEM.category,
      condition: RPX6_ITEM.item_condition,
      conditionHeader: 'AUTHENTIC HAND-SIGNED COLLECTIBLE',
      conditionSubheader: 'Original condition subheader.',
      features: 'Original feature line 1\nOriginal feature line 2',
      specs: 'Sport: Ice Hockey\nPlayer: Bill Ranford',
      compatibility: '',
      description: 'Original detailed body.',
      includedInSale: 'Exact card pictured',
      aiGeneratedMiddleSection: '<div>Old stale middle section</div>',
      aiPlatformPayloads: {
        ebay: { payload: { title: 'Keep eBay Title', description_html: '<div>Stale HTML</div>' } }
      },
      customEbayTitle: 'Bill Ranford Signed Hockey Card COJO',
      customChannelTitles: { facebook: '', mercari: '', whatnot: '', reverb: '' }
    };

    const baselineSnap = buildWorkspaceDirtySnapshot(initialState);

    // Proposed output includes out-of-scope title and price injected directly to prove client guard too
    const enforced = enforceAiScopeFields(AI_SCOPE_IDS.DESCRIPTION_ONLY, {
      condition_subheader: 'Fresh condition highlight.',
      features: ['Sharp corners', 'Bold autograph'],
      description: 'Updated buyer-facing detailed description.',
      title: 'MUST IGNORE',
      price: 999
    });
    const diffs = buildScopeDiffEntries(AI_SCOPE_IDS.DESCRIPTION_ONLY, initialState, enforced.proposed);
    assert.deepEqual(diffs.map(d => d.field).sort(), ['condition_subheader', 'description', 'features']);

    // Discard leaves state and dirty snapshot byte-identical
    assert.equal(buildWorkspaceDirtySnapshot(initialState), baselineSnap);

    // Apply mutates ONLY description components + clears stale description overrides
    const applied = applyScopedProposalToState(AI_SCOPE_IDS.DESCRIPTION_ONLY, initialState, {
      ...enforced.proposed,
      title: 'MUST STILL BE IGNORED',
      price: 999
    });
    assert.equal(applied.conditionSubheader, 'Fresh condition highlight.');
    assert.equal(applied.features, 'Sharp corners\nBold autograph');
    assert.equal(applied.description, 'Updated buyer-facing detailed description.');
    assert.equal(applied.aiGeneratedMiddleSection, '');
    assert.equal(applied.aiPlatformPayloads.ebay.payload.description_html, undefined);
    assert.equal(applied.aiPlatformPayloads.ebay.payload.title, 'Keep eBay Title');
    assert.equal(applied.title, initialState.title);
    assert.equal(applied.customEbayTitle, initialState.customEbayTitle);
    assert.equal(applied.specs, initialState.specs);
    assert.equal(applied.compatibility, initialState.compatibility);
    assert.notEqual(buildWorkspaceDirtySnapshot(applied), baselineSnap, 'Apply must mark workspace dirty');

    // Feed post-apply OP-260727-RPX6 description into real buildPushPreview against live eBay snapshot
    const originalHtml = generateEbayCopy(RPX6_ITEM, {
      title: initialState.customEbayTitle,
      conditionSubheader: initialState.conditionSubheader,
      features: initialState.features,
      description: initialState.description,
      specs: [{ label: 'Sport', value: 'Ice Hockey' }, { label: 'Player', value: 'Bill Ranford' }]
    }).htmlBody;
    const updatedHtml = generateEbayCopy(RPX6_ITEM, {
      title: applied.customEbayTitle,
      conditionSubheader: applied.conditionSubheader,
      features: applied.features,
      description: applied.description,
      specs: [{ label: 'Sport', value: 'Ice Hockey' }, { label: 'Player', value: 'Bill Ranford' }]
    }).htmlBody;

    const mockDb = {
      prepare() {
        return {
          bind() {
            return {
              all: async () => ({ results: [] }),
              first: async () => null
            };
          }
        };
      }
    };

    const preview = await buildPushPreview({
      env: { DB: mockDb, JWT_SECRET: 'test-preview-secret' },
      userId: 'usr-123',
      actor: 'ui',
      item: RPX6_ITEM,
      liveInventory: {
        sku: RPX6_ITEM.ebay_inventory_sku,
        condition: 'LIKE_NEW',
        availability: { shipToLocationAvailability: { quantity: 1 } },
        product: {
          title: RPX6_ITEM.item_name,
          description: originalHtml,
          imageUrls: ['https://i.ebayimg.com/images/g/rpx6img/s-l1600.jpg'],
          aspects: {
            Sport: ['Ice Hockey'],
            Player: ['Bill Ranford'],
            Autographed: ['Yes']
          }
        }
      },
      liveOffer: {
        offerId: RPX6_ITEM.ebay_offer_id,
        sku: RPX6_ITEM.ebay_inventory_sku,
        categoryId: '27286',
        listingDescription: originalHtml,
        availableQuantity: 1,
        pricingSummary: { price: { value: '33.82', currency: 'USD' } },
        listingPolicies: { fulfillmentPolicyId: 'pol-ship-1' },
        listing: { listingId: RPX6_ITEM.ebay_listing_id }
      },
      patch: {
        description: updatedHtml
      },
      includeStoredAspectsWhenOmitted: true
    });

    const changedFields = preview.changed_fields.map(f => f.field).sort();
    // Description changed + pre-existing aspects drift (Color/Inscription from attributes)
    assert.deepEqual(changedFields, ['aspects', 'description']);
    for (const untouched of ['title', 'price', 'quantity', 'shipping_policy', 'image_urls']) {
      const entry = preview.changed_fields.find(f => f.field === untouched);
      assert.equal(entry, undefined, `${untouched} must remain unchanged after description_only apply`);
    }
  });

  test('title_suggestions never auto-applies and picking one updates only that channel title', () => {
    const state = {
      title: RPX6_ITEM.item_name,
      customEbayTitle: 'Original eBay Title',
      customChannelTitles: {
        facebook: 'Original FB',
        mercari: 'Original Mercari',
        whatnot: 'Original Whatnot',
        reverb: 'Original Reverb'
      },
      description: 'Keep description untouched'
    };

    const afterBulk = applyScopedProposalToState(AI_SCOPE_IDS.TITLE_SUGGESTIONS, state, {
      channel_titles: {
        ebay: ['Suggested eBay Title'],
        facebook: ['Suggested FB Title']
      }
    });
    assert.deepEqual(afterBulk, state, 'title_suggestions must never auto-apply');

    const afterFbPick = applyChannelTitlePick(state, 'facebook', 'Picked FB Title');
    assert.equal(afterFbPick.customChannelTitles.facebook, 'Picked FB Title');
    assert.equal(afterFbPick.customChannelTitles.mercari, 'Original Mercari');
    assert.equal(afterFbPick.customChannelTitles.whatnot, 'Original Whatnot');
    assert.equal(afterFbPick.customChannelTitles.reverb, 'Original Reverb');
    assert.equal(afterFbPick.customEbayTitle, 'Original eBay Title');
    assert.equal(afterFbPick.description, 'Keep description untouched');

    const afterEbayPick = applyChannelTitlePick(afterFbPick, 'ebay', 'Picked eBay Title');
    assert.equal(afterEbayPick.customEbayTitle, 'Picked eBay Title');
    assert.equal(afterEbayPick.customChannelTitles.facebook, 'Picked FB Title');
  });

  it('keeps single AI control visible across views, preselects shortcuts without running, preserves view state, and resets on reopen', async () => {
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
      const { ListingCopyModal, INITIAL_WORKSPACE_STATE } = await vite.ssrLoadModule('/src/components/ListingCopyModal.jsx');
      const { WorkspaceAiPanel } = await vite.ssrLoadModule('/src/components/listing/WorkspaceAiPanel.jsx');

      // 1. SSR: WorkspaceAiPanel shows all 4 scopes with plain-language descriptions before Run
      const panelHtml = renderToString(
        React.createElement(WorkspaceAiPanel, {
          isOpen: true,
          onClose: () => {},
          selectedScope: AI_SCOPE_IDS.DESCRIPTION_ONLY,
          onSelectScope: () => {},
          activePlatform: 'ebay',
          running: false,
          error: '',
          onRun: () => {},
          pendingProposal: null
        })
      );
      for (const scopeId of AI_SCOPE_ORDER) {
        assert.ok(panelHtml.includes(AI_SCOPES[scopeId].label), `Panel must list ${AI_SCOPES[scopeId].label}`);
      }
      assert.ok(panelHtml.includes('Run AI (Description only)'));
      assert.ok(panelHtml.includes('Preview before apply'));

      // 2. SSR: ListingCopyModal renders single header button & no legacy Enhancer card
      const modalHtml = renderToString(
        React.createElement(ListingCopyModal, {
          isOpen: true,
          item: RPX6_ITEM,
          onClose: () => {},
          onBackToItemDetails: () => {}
        })
      );
      assert.ok(modalHtml.includes('Regenerate with AI'));
      assert.equal(modalHtml.includes('Gemini AI Listing Enhancer'), false);
      assert.equal(modalHtml.includes('AI Condition &amp; Details'), false);

      // 3. Stateful lifecycle harness: shortcuts preselect without calling fetch; view state stays intact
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
      const textOf = (node) => {
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) return node.map(textOf).join('');
        if (node?.props?.children) return textOf(node.props.children);
        return '';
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

      let aiFetchCalls = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.includes('/api/ai/')) {
          aiFetchCalls++;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              scope: 'description_only',
              platform: 'facebook',
              allowed_fields: ['condition_subheader', 'features', 'description'],
              proposed: {
                condition_subheader: 'Updated subheader via AI',
                features: 'New bullet 1\nNew bullet 2',
                description: 'New buyer-facing description body.'
              },
              ignored_out_of_scope_fields: ['title', 'price']
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({ listings: [] }) };
      };

      try {
        // Open modal and initialize baseline snapshot
        let tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });

        // Switch to Facebook tab and collapse details form
        const fbTab = findElements(tree, el => el.type === 'button' && textOf(el).includes('Facebook'))[0];
        assert.ok(fbTab, 'Facebook tab must exist');
        fbTab.props.onClick();
        const toggleBtn = findElements(tree, el => el.type === 'button' && textOf(el).includes('Hide Details Form'))[0];
        toggleBtn.props.onClick();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });

        // Single header AI button remains visible on non-eBay tab with form collapsed
        assert.equal(states[0], 'facebook');
        assert.equal(states[3], false);
        const headerAiBtn = findElements(tree, el => el.type === 'button' && textOf(el).includes('Regenerate with AI'));
        assert.equal(headerAiBtn.length, 1, 'Exactly one Regenerate with AI button in header');

        // Shortcut: AI Full Optimize opens panel preselected to full_optimize with 0 AI fetch calls
        const fullShortcut = findElements(tree, el => el.type === 'button' && textOf(el).includes('AI Full Optimize'))[0];
        assert.ok(fullShortcut);
        fullShortcut.props.onClick();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        let panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        assert.equal(panel.props.isOpen, true);
        assert.equal(panel.props.selectedScope, AI_SCOPE_IDS.FULL_OPTIMIZE);
        assert.equal(aiFetchCalls, 0, 'Shortcut must not call AI endpoint automatically');

        // Switch to Title Ideas shortcut on Facebook (passed as prop into FacebookListingPanel)
        const fbPanel = findElements(tree, el => el.props && typeof el.props.onOpenAiTitleSuggestions === 'function' && 'curFacebook' in el.props)[0];
        assert.ok(fbPanel, 'FacebookListingPanel must receive onOpenAiTitleSuggestions shortcut prop');
        fbPanel.props.onOpenAiTitleSuggestions();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        assert.equal(panel.props.selectedScope, AI_SCOPE_IDS.TITLE_SUGGESTIONS);
        assert.equal(aiFetchCalls, 0);

        // Select description_only, run AI, verify diff preview & view state preserved
        panel.props.onSelectScope(AI_SCOPE_IDS.DESCRIPTION_ONLY);
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        await panel.props.onRun();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        assert.equal(aiFetchCalls, 1);
        assert.equal(states[0], 'facebook', 'Running AI must preserve active channel tab');
        assert.equal(states[3], false, 'Running AI must preserve collapsed details form');

        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        assert.ok(panel.props.pendingProposal, 'Diff proposal must be staged before Apply');
        assert.deepEqual(panel.props.pendingProposal.ignored_out_of_scope_fields, ['title', 'price']);

        // Discard leaves dirty state false
        panel.props.onDiscardProposal();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        assert.equal(textOf(tree).includes('Unsaved changes'), false, 'Discard must not mark workspace dirty');

        // Run again and Apply -> marks workspace dirty while preserving view state
        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        await panel.props.onRun();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        panel.props.onApplyProposal();
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        assert.equal(states[0], 'facebook', 'Applying AI must preserve active channel tab');
        assert.equal(states[3], false, 'Applying AI must preserve collapsed details form');
        assert.ok(textOf(tree).includes('Unsaved changes'), 'Applying AI must mark workspace dirty');

        // Close and reopen resets both UI-021b view state and AI panel state
        renderCycle({ isOpen: false, item: null });
        renderCycle({ isOpen: true, item: RPX6_ITEM });
        tree = renderCycle({ isOpen: true, item: RPX6_ITEM });
        assert.equal(states[0], INITIAL_WORKSPACE_STATE.platform);
        assert.equal(states[1], INITIAL_WORKSPACE_STATE.format);
        assert.equal(states[3], INITIAL_WORKSPACE_STATE.showEditor);
        panel = findElements(tree, el => el.type === WorkspaceAiPanel)[0];
        assert.equal(panel.props.isOpen, false);
        assert.equal(panel.props.selectedScope, AI_SCOPE_IDS.DESCRIPTION_ONLY);
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      await vite.close();
    }
  });
});
