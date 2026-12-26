import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { buildDynamicSyncHeaderSummary } from '../functions/utils/syncModel.js';
import {
  extractPushPatchFromBody,
  buildPushPreview,
  buildOutpostComparableState,
  buildEbayComparableState,
  mergeAspects
} from '../functions/utils/syncPreview.js';
import {
  normalizeAspectsForSnapshot,
  valuesEqualNormalized,
  buildSideSnapshot,
  compareThreeWay,
  computeAspectsSyncStatus
} from '../functions/utils/syncSnapshot.js';
import { resolveOutpostComparableAspects } from '../functions/utils/ebayAspects.js';
import { buildPushAspectsPatch } from '../src/utils/ebayAspectsForm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const dummyEnv = {
  DB: null,
  JWT_SECRET: 'test-jwt-secret-aspects-consistency-32-ok!'
};

function makeRanfordItem(attrOverrides = {}, itemOverrides = {}) {
  const attrs = {
    ebay_title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90 Inscribed COJO Holog',
    ebay_description: '<div typeof="Product"><p>Outpost new description</p></div>',
    category_id: '27286',
    team_or_band: 'Edmonton Oilers',
    inscription: 'SC 88, 90',
    color: 'Black',
    ebay_aspects: {
      Player: 'Bill Ranford',
      Sport: 'Hockey',
      Product: 'Puck',
      'Original/Reprint': 'Original',
      Team: 'Edmonton Oilers',
      'Autograph Authentication': 'COJO Sport Collectables',
      'Country of Origin': 'Canada',
      'Event/Tournament': 'Stanley Cup',
      Signed: 'Yes'
    },
    ...attrOverrides
  };
  return {
    id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
    user_id: 'usr-test-1',
    sku: 'OP-260727-RPX6',
    item_name: 'Bill Ranford Signed Oilers Logo Hockey Puck',
    status: 'Listed',
    listing_status: 'Active',
    ebay_listing_id: '336816268836',
    ebay_offer_id: '426253881011',
    ebay_inventory_sku: 'OP-260727-RPX6',
    current_list_price: 33.82,
    buyer_shipping_cost: 0,
    quantity: 1,
    item_condition: 'Like New',
    athlete_person: 'Bill Ranford',
    sport_genre: 'Hockey',
    authenticator: 'COJO',
    cert_number: null,
    attributes: JSON.stringify(attrs),
    ...itemOverrides
  };
}

const RANFORD_LIVE_ASPECTS = {
  Sport: ['Hockey'],
  Player: ['Bill Ranford'],
  League: ['NHL'],
  Inscription: ['SC 88, 90'],
  Position: ['Goaltender'],
  Signed: ['Yes'],
  'Original/Reprint': ['Original'],
  'Autograph Authentication': ['COJO Sport Collectables'],
  Product: ['Puck'],
  Team: ['Edmonton Oilers'],
  'Country of Origin': ['Canada'],
  'Event/Tournament': ['Stanley Cup']
};

function makeLiveState({
  sku = 'OP-260727-RPX6',
  listingId = '336816268836',
  offerId = '426253881011',
  title = 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90 Inscribed COJO Holog',
  description = '<div><p>Legacy live eBay description</p></div>',
  aspects = RANFORD_LIVE_ASPECTS,
  price = '33.82',
  quantity = 1,
  imageUrls = ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg']
} = {}) {
  return {
    liveInventory: {
      sku,
      condition: 'USED_EXCELLENT',
      product: { title, description, aspects, imageUrls },
      availability: { shipToLocationAvailability: { quantity } }
    },
    liveOffer: {
      offerId,
      sku,
      categoryId: '27286',
      status: 'PUBLISHED',
      availableQuantity: quantity,
      listingDescription: description,
      pricingSummary: { price: { value: price, currency: 'USD' } },
      listing: { listingId, listingStatus: 'ACTIVE', soldQuantity: 0 }
    }
  };
}

describe('Aspects classification consistency across modal, Reconcile, and API sync-preview', () => {
  test('buildPushAspectsPatch starts from stored Outpost aspects, preserves Color/Inscription, layers edits, and avoids alias duplicates', () => {
    const item = makeRanfordItem();
    const attrs = JSON.parse(item.attributes);
    const stored = resolveOutpostComparableAspects(item, attrs);
    assert.deepEqual(stored.Color, ['Black']);
    assert.deepEqual(stored.Inscription, ['SC 88, 90']);

    // Taxonomy defs omitted Color and Inscription, and used alias Player/Athlete
    const formAspects = {
      'Player/Athlete': 'Bill Ranford',
      Sport: 'Hockey',
      Team: 'Edmonton Oilers'
    };
    const combined = buildPushAspectsPatch(stored, formAspects, new Set());
    assert.deepEqual(combined.Color, ['Black'], 'Untouched structured aspect Color must survive');
    assert.deepEqual(combined.Inscription, ['SC 88, 90'], 'Untouched structured aspect Inscription must survive');
    assert.deepEqual(combined['Player/Athlete'], ['Bill Ranford']);
    assert.equal(Object.prototype.hasOwnProperty.call(combined, 'Player'), false, 'Alias key Player must not duplicate Player/Athlete');

    // Explicit edit wins on collision
    const edited = buildPushAspectsPatch(stored, { Team: 'Edmonton Oilers (Vintage)' }, new Set(['Team']));
    assert.deepEqual(edited.Team, ['Edmonton Oilers (Vintage)']);
    assert.deepEqual(edited.Color, ['Black']);

    // Explicit clear removes ONLY the touched key
    const cleared = buildPushAspectsPatch(stored, {}, new Set(['Event/Tournament']));
    assert.equal(Object.prototype.hasOwnProperty.call(cleared, 'Event/Tournament'), false);
    assert.deepEqual(cleared.Color, ['Black']);
  });

  test('OP-260727-RPX6 agrees across push modal patch, implicit sync-preview, explicit patch omitting aspects, and Reconcile', async () => {
    const item = makeRanfordItem();
    const attrs = JSON.parse(item.attributes);
    const { liveInventory, liveOffer } = makeLiveState();
    const outpostState = buildOutpostComparableState(item, attrs);
    const ebayState = buildEbayComparableState(liveInventory, liveOffer);

    // Baseline matched live eBay before Color & description changed (image_urls & condition aligned)
    const alignedItem = makeRanfordItem(
      { image_urls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg'] },
      { item_condition: 'USED_EXCELLENT' }
    );
    const alignedAttrs = JSON.parse(alignedItem.attributes);
    const alignedOutpostState = buildOutpostComparableState(alignedItem, alignedAttrs);
    const baseline = await buildSideSnapshot({
      ...ebayState,
      aspects: RANFORD_LIVE_ASPECTS,
      description: '<div><p>Legacy live eBay description</p></div>'
    });
    const snapshotRow = {
      ebay_listing_id: alignedItem.ebay_listing_id,
      ebay_inventory_sku: alignedItem.ebay_inventory_sku,
      outpost_snapshot_json: JSON.stringify(baseline.snapshot),
      ebay_snapshot_json: JSON.stringify(baseline.snapshot),
      outpost_field_hashes_json: JSON.stringify(baseline.fieldHashes),
      ebay_field_hashes_json: JSON.stringify(baseline.fieldHashes)
    };

    // 1. Reconcile
    const reconcile = await compareThreeWay(snapshotRow, alignedItem, alignedOutpostState, ebayState);
    assert.equal(reconcile.outcome, 'push_available');
    assert.deepEqual(reconcile.field_summary.push_fields, ['description', 'aspects']);

    // 2. Modal patch built from stored + taxonomy-filtered form aspects
    const storedAspects = resolveOutpostComparableAspects(item, attrs);
    const modalAspectsPatch = buildPushAspectsPatch(storedAspects, {
      Player: 'Bill Ranford',
      Sport: 'Hockey',
      Product: 'Puck',
      Team: 'Edmonton Oilers'
    }, new Set());
    const modalPatch = extractPushPatchFromBody({
      patch: {
        title: attrs.ebay_title,
        description: attrs.ebay_description,
        aspects: modalAspectsPatch
      }
    }).patch;

    const modalPreview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: modalPatch,
      includeStoredAspectsWhenOmitted: true
    });

    // 3. API implicit sync-preview (patch: {})
    const implicitPreview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'muse_api',
      item,
      liveInventory,
      liveOffer,
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });

    // 4. API explicit patch omitting aspects
    const omittedAspectsPreview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'muse_api',
      item,
      liveInventory,
      liveOffer,
      patch: { title: attrs.ebay_title, description: attrs.ebay_description },
      includeStoredAspectsWhenOmitted: true
    });

    for (const [label, preview] of [
      ['push modal', modalPreview],
      ['implicit API', implicitPreview],
      ['omitted-aspects API', omittedAspectsPreview]
    ]) {
      const asp = preview.fields.find(f => f.field === 'aspects');
      const desc = preview.fields.find(f => f.field === 'description');
      assert.equal(asp?.changed, true, `${label}: aspects must be changed=true`);
      assert.equal(asp?.default_selected, true, `${label}: aspects must be default_selected=true`);
      assert.equal(desc?.changed, true, `${label}: description must be changed=true`);
      assert.equal(preview.changed_count, 2, `${label}: expected 2 changed fields`);
      assert.equal(preview.selected_count, 2, `${label}: expected 2 selected fields`);
      assert.equal(
        buildDynamicSyncHeaderSummary({
          direction: 'push',
          listingId: '336816268836',
          selectedFields: preview.selected_fields_default,
          changedFields: preview.changed_fields
        }),
        'Push to eBay: 2 fields (Description, Item Specifics (Aspects)) on listing 336816268836 will change.',
        `${label}: headline mismatch`
      );
      assert.equal(
        buildDynamicSyncHeaderSummary({
          direction: 'push',
          listingId: '336816268836',
          selectedFields: ['description'],
          changedFields: preview.changed_fields
        }),
        'Push to eBay: 1 field (Description) on listing 336816268836 will change.',
        `${label}: unchecked Aspects headline must drop 2 -> 1`
      );
      for (const prot of ['current_list_price', 'quantity', 'buyer_shipping_cost', 'image_urls']) {
        assert.equal(preview.fields.find(f => f.field === prot)?.default_selected, false, `${label}: ${prot} stays unchecked`);
      }
      assert.deepEqual(asp.proposed_value.Color, ['Black'], `${label}: Color must be in proposed aspects`);
      assert.equal(Object.keys(asp.proposed_value).length, 13, `${label}: 12 live + Color = 13 keys`);
    }

    // 5. Listing tab aspects_sync matches (Outpost lacks eBay-only league/position until push writes mergedAspects back)
    const aspSync = computeAspectsSyncStatus(item, baseline.snapshot, { last_advanced_at: '2026-12-26 15:36:47' });
    assert.equal(aspSync.status, 'differs');
    assert.deepEqual(aspSync.diff_keys, ['color', 'league', 'position']);

    // Once merged aspects (13 keys) are persisted back on Outpost & baseline after push, status flips to in_sync
    const postPushItem = makeRanfordItem({ ebay_aspects: modalPreview.fields.find(f => f.field === 'aspects').proposed_value });
    const postPushSnap = { aspects: modalPreview.fields.find(f => f.field === 'aspects').proposed_value };
    const aspAfterPush = computeAspectsSyncStatus(postPushItem, postPushSnap, { last_advanced_at: '2026-12-26 16:05:00' });
    assert.equal(aspAfterPush.status, 'in_sync');
    assert.deepEqual(aspAfterPush.diff_keys, []);
  });

  test('normalization equivalence covers key casing, aliases, value order, multi-value, empty vs absent, whitespace, and authenticator aliases', async () => {
    const a = {
      Player: '  Bill   Ranford ',
      TEAM: ['Edmonton Oilers', 'Edmonton Oilers'],
      Features: ['Signed', 'Authenticated'],
      'Autograph Authentication': 'COJO Sport Collectables',
      'Autograph Inscription': 'SC 88, 90',
      'Empty Key': [''],
      'Null Key': null,
      'Empty Arr': []
    };
    const b = {
      'player/athlete': ['Bill Ranford'],
      'sports team': 'Edmonton Oilers',
      features: ['Authenticated', 'Signed'],
      'autograph authentication': ['COJO'],
      inscription: ['SC 88, 90']
    };
    assert.deepEqual(normalizeAspectsForSnapshot(a), normalizeAspectsForSnapshot(b));
    assert.equal(valuesEqualNormalized('aspects', a, b), true);

    const merged = mergeAspects(b, a);
    assert.deepEqual(merged.added, []);
    assert.deepEqual(merged.updated, []);
    assert.equal(merged.unchanged, 5);

    const item = makeRanfordItem({
      ebay_description: '<div><p>Same description</p></div>',
      color: '',
      team_or_band: '',
      inscription: 'SC 88, 90',
      ebay_aspects: a
    }, {
      athlete_person: '',
      sport_genre: '',
      authenticator: 'COJO'
    });
    const { liveInventory, liveOffer } = makeLiveState({
      description: '<div><p>Same description</p></div>',
      aspects: b
    });

    const explicitPreview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: {
        title: JSON.parse(item.attributes).ebay_title,
        description: '<div><p>Same description</p></div>',
        aspects: buildPushAspectsPatch(resolveOutpostComparableAspects(item, JSON.parse(item.attributes)), a)
      },
      includeStoredAspectsWhenOmitted: true
    });
    const implicitPreview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'muse_api',
      item,
      liveInventory,
      liveOffer,
      patch: {},
      includeStoredAspectsWhenOmitted: true
    });
    assert.equal(explicitPreview.fields.find(f => f.field === 'aspects').changed, false);
    assert.equal(implicitPreview.fields.find(f => f.field === 'aspects').changed, false);
    assert.equal(explicitPreview.no_changes, true);
    assert.equal(implicitPreview.no_changes, true);

    const aspSync = computeAspectsSyncStatus(item, { aspects: b }, { last_advanced_at: '2026-12-26 16:00:00' });
    assert.equal(aspSync.status, 'in_sync');
    assert.deepEqual(aspSync.diff_keys, []);

    const aspUnknown = computeAspectsSyncStatus(item, null, null);
    assert.equal(aspUnknown.status, 'unknown');
  });

  test('cross-surface agreement holds across 5 sampled listed items with stored structured aspect drift plus 1 in-sync control', async () => {
    const samples = [
      {
        sku: 'OP-260701-M2NK',
        itemExtra: { cert_number: '4W458065' },
        attrExtra: { color: 'Blonde' },
        ebayAspects: { Player: ['Sammy Sosa'], Sport: ['Baseball'], Team: ['Chicago Cubs'] },
        expectedChanged: true
      },
      {
        sku: 'OP-260707-GAY4',
        itemExtra: {},
        attrExtra: { size: 'XL', color: 'Blue', jersey_number: '4' },
        ebayAspects: { Player: ['Example'], Sport: ['Hockey'] },
        expectedChanged: true
      },
      {
        sku: 'OP-260626-V2SQ',
        itemExtra: {},
        attrExtra: { color: 'Brown' },
        ebayAspects: { Sport: ['Baseball'] },
        expectedChanged: true
      },
      {
        sku: 'OP-260626-ZFEE',
        itemExtra: {},
        attrExtra: { size: '8x10', color: 'Multicolor' },
        ebayAspects: { Sport: ['TV'], Team: ['The Simpsons'] },
        expectedChanged: true
      },
      {
        sku: 'OP-260701-9EUB',
        itemExtra: { cert_number: '4W231054' },
        attrExtra: { size: 'XL', color: 'White', is_custom_jersey: true, jersey_number: '25' },
        ebayAspects: { Sport: ['Baseball'], Team: ['Chicago Cubs'] },
        expectedChanged: true
      },
      {
        sku: 'OP-CTRL-SYNC',
        itemExtra: { authenticator: 'JSA', athlete_person: 'Wayne Gretzky', sport_genre: 'Hockey' },
        attrExtra: { color: '', inscription: '', team_or_band: 'Edmonton Oilers' },
        ebayAspects: { 'Player/Athlete': ['Wayne Gretzky'], Sport: ['Hockey'], Team: ['Edmonton Oilers'], 'Autograph Authentication': ['James Spence Authentication (JSA)'] },
        outpostAspects: { Player: 'Wayne Gretzky', Sport: ['Hockey'], Team: ['Edmonton Oilers'], 'Autograph Authentication': ['JSA'] },
        expectedChanged: false
      }
    ];

    for (const s of samples) {
      const outpostAspects = s.outpostAspects || s.ebayAspects;
      const item = makeRanfordItem(
        {
          ebay_description: '<div><p>Same</p></div>',
          ebay_aspects: outpostAspects,
          inscription: '',
          team_or_band: '',
          color: '',
          ...s.attrExtra
        },
        {
          id: `item-${s.sku}`,
          sku: s.sku,
          ebay_inventory_sku: s.sku,
          athlete_person: '',
          sport_genre: '',
          authenticator: '',
          cert_number: null,
          ...s.itemExtra
        }
      );
      const attrs = JSON.parse(item.attributes);
      const { liveInventory, liveOffer } = makeLiveState({
        sku: s.sku,
        description: '<div><p>Same</p></div>',
        aspects: s.ebayAspects
      });
      const outpostState = buildOutpostComparableState(item, attrs);
      const ebayState = buildEbayComparableState(liveInventory, liveOffer);
      const baseline = await buildSideSnapshot(ebayState);
      const snapRow = {
        ebay_listing_id: item.ebay_listing_id,
        ebay_inventory_sku: item.ebay_inventory_sku,
        outpost_snapshot_json: JSON.stringify(baseline.snapshot),
        ebay_snapshot_json: JSON.stringify(baseline.snapshot),
        outpost_field_hashes_json: JSON.stringify(baseline.fieldHashes),
        ebay_field_hashes_json: JSON.stringify(baseline.fieldHashes)
      };

      const reconcile = await compareThreeWay(snapRow, item, outpostState, ebayState);
      const reconcileAspChanged = reconcile.field_summary.push_fields.includes('aspects') || reconcile.field_summary.conflict_fields.includes('aspects');

      const implicitPreview = await buildPushPreview({
        env: dummyEnv,
        userId: 'usr-test-1',
        actor: 'muse_api',
        item,
        liveInventory,
        liveOffer,
        patch: {},
        includeStoredAspectsWhenOmitted: true
      });
      const modalPatch = buildPushAspectsPatch(resolveOutpostComparableAspects(item, attrs), outpostAspects, new Set());
      const modalPreview = await buildPushPreview({
        env: dummyEnv,
        userId: 'usr-test-1',
        actor: 'jon_ui',
        item,
        liveInventory,
        liveOffer,
        patch: { title: attrs.ebay_title, description: attrs.ebay_description, aspects: modalPatch },
        includeStoredAspectsWhenOmitted: true
      });
      const aspSync = computeAspectsSyncStatus(item, baseline.snapshot, { last_advanced_at: '2026-12-26 16:00:00' });

      assert.equal(reconcileAspChanged, s.expectedChanged, `${s.sku}: reconcile aspects changed mismatch`);
      assert.equal(implicitPreview.fields.find(f => f.field === 'aspects').changed, s.expectedChanged, `${s.sku}: implicit API mismatch`);
      assert.equal(modalPreview.fields.find(f => f.field === 'aspects').changed, s.expectedChanged, `${s.sku}: push modal mismatch`);
      assert.equal(aspSync.status, s.expectedChanged ? 'differs' : 'in_sync', `${s.sku}: aspects_sync mismatch`);
    }
  });

  test('ListingCopyModal uses buildPushAspectsPatch and touched files contain zero em dashes', () => {
    const lcm = fs.readFileSync(path.join(outpostRoot, 'src/components/ListingCopyModal.jsx'), 'utf8');
    assert.match(lcm, /buildPushAspectsPatch/);
    assert.match(lcm, /resolveOutpostComparableAspects/);
    assert.match(lcm, /buildPushPatch:\s*\(savedItem\)\s*=>/);

    const touchedFiles = [
      'functions/utils/syncPreview.js',
      'functions/api/ebay/sync-preview.js',
      'functions/utils/syncSnapshot.js',
      'functions/api/comps/pricing.js',
      'src/utils/ebayAspectsForm.js',
      'src/components/ListingCopyModal.jsx',
      'src/components/sync/DiffFieldView.jsx',
      'src/components/EditItemModal.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'tests/aspects-classification-consistency.test.js'
    ];
    for (const rel of touchedFiles) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
    }
  });

  test('SSR renders Listing tab Item Specifics sync status and SyncDiffModal 2-field Ranford push preview', async () => {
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
      const stripComments = (s) => s.replace(/<!--\s*-->/g, '');
      const { EditTabFinancials } = await vite.ssrLoadModule('/src/components/edit/EditTabFinancials.jsx');
      const { SyncDiffModal } = await vite.ssrLoadModule('/src/components/sync/SyncDiffModal.jsx');
      const { DiffFieldView } = await vite.ssrLoadModule('/src/components/sync/DiffFieldView.jsx');

      const item = makeRanfordItem();
      const form = {
        ...item,
        platform: 'eBay',
        ebay_listing_id: '336816268836',
        ebay_offer_id: '426253881011',
        current_list_price: '33.82',
        est_shipping_cost: '6.95',
        target_margin_pct: '20',
        platform_fee_pct: '13.25',
        platform_flat_fee: '0.40'
      };

      const listingDiffers = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'differs' },
          aspectsSync: { status: 'differs', diff_keys: ['color'] },
          onReviewPush: () => {}
        })
      ));
      assert.match(listingDiffers, /Item Specifics:\s*<strong[^>]*>Differs from eBay<\/strong>/);

      const listingMatches = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'in_sync' },
          aspectsSync: { status: 'in_sync', diff_keys: [] },
          onReviewPush: () => {}
        })
      ));
      assert.match(listingMatches, /Item Specifics:\s*<strong[^>]*>Matches eBay<\/strong>/);

      const listingUnknown = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: null,
          aspectsSync: null,
          onReviewPush: () => {}
        })
      ));
      assert.match(listingUnknown, /Item Specifics:\s*<strong[^>]*>Not yet compared<\/strong>/);

      const attrs = JSON.parse(item.attributes);
      const { liveInventory, liveOffer } = makeLiveState();
      const preview = await buildPushPreview({
        env: dummyEnv,
        userId: 'usr-test-1',
        actor: 'jon_ui',
        item,
        liveInventory,
        liveOffer,
        patch: {
          title: attrs.ebay_title,
          description: attrs.ebay_description,
          aspects: buildPushAspectsPatch(resolveOutpostComparableAspects(item, attrs), {}, new Set())
        },
        includeStoredAspectsWhenOmitted: true
      });
      const modalHtml = stripComments(renderToString(
        React.createElement(SyncDiffModal, {
          isOpen: true,
          item,
          direction: 'push',
          initialPreview: preview,
          onClose: () => {}
        })
      ));
      assert.ok(modalHtml.includes('Push to eBay: 2 fields (Description, Item Specifics (Aspects)) on listing 336816268836 will change.'));
      assert.ok(modalHtml.includes('Push 2 fields to eBay'));
      assert.ok(modalHtml.includes('aria-label="Select Item Specifics (Aspects)"'));

      // Equivalent aliases & authenticator labels show 0 changed in AspectsDiffView
      const diffViewHtml = stripComments(renderToString(
        React.createElement(DiffFieldView, {
          field: 'aspects',
          outpostValue: { Player: '  Bill   Ranford ', 'Autograph Authentication': 'COJO Sport Collectables' },
          ebayValue: { 'Player/Athlete': ['Bill Ranford'], 'Autograph Authentication': ['COJO'] }
        })
      ));
      assert.ok(diffViewHtml.includes('0 changed'));
    } finally {
      await vite.close();
    }
  });
});
