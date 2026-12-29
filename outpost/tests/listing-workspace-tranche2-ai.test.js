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
      'src/components/edit/EditTabListing.jsx',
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

    const modalSrc = readOutpostFile('src/components/edit/EditTabListing.jsx');
    assert.equal(modalSrc.includes('Gemini AI Listing Enhancer'), false, 'Duplicate Gemini AI Listing Enhancer card must be removed');
    assert.equal(modalSrc.includes('Auto-Generate AI Description'), false, 'Old eBay tab Auto-Generate button must be removed');
    assert.ok(modalSrc.includes('Regenerate with AI'), 'Merged Listing tab must expose single Regenerate with AI control');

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

  it('keeps single AI control visible on merged EditTabListing and renders WorkspaceAiPanel scopes', async () => {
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
      const { WorkspaceAiPanel } = await vite.ssrLoadModule('/src/components/listing/WorkspaceAiPanel.jsx');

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

      const tabHtml = renderToString(
        React.createElement(EditTabListing, {
          item: RPX6_ITEM,
          form: { ...RPX6_ITEM, current_list_price: '33.82' },
          updateField: () => {},
          allPlatforms: ['eBay']
        })
      );
      assert.ok(tabHtml.includes('Regenerate with AI'));
      assert.equal(tabHtml.includes('Gemini AI Listing Enhancer'), false);
    } finally {
      await vite.close();
    }
  });
});
