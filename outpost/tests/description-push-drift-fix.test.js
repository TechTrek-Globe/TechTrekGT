import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import {
  canonicalizeSyncFieldName,
  buildDynamicSyncHeaderSummary
} from '../functions/utils/syncModel.js';
import {
  extractPushPatchFromBody,
  buildPushPreview
} from '../functions/utils/syncPreview.js';
import {
  normalizeDescriptionForSnapshot,
  valuesEqualNormalized,
  buildSideSnapshot,
  compareThreeWay,
  computeDescriptionSyncStatus
} from '../functions/utils/syncSnapshot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

function buildPaddedHtml(base, targetLen) {
  const filler = '<span>Authentic Edmonton Oilers puck memorabilia detail.</span>';
  let out = base;
  while (out.length < targetLen) out += filler;
  return out.slice(0, targetLen - 6) + '</div>';
}

const OUTPOST_6138 = buildPaddedHtml(
  '<div typeof="Product" style="max-width:900px;background-color:#ffffff;color:#111111;"><p>Bill Ranford Signed Edmonton Oilers Hockey Puck</p>',
  6138
);
const EBAY_10340 = buildPaddedHtml(
  '<div style="width:100%;font-family:Arial,sans-serif;" data-darkreader-inline-border-bottom=""><p>Legacy Template Bill Ranford Puck</p>',
  10340
);

function makeItemFixture(overrides = {}) {
  return {
    id: 'item-f9989806-0f74-4871-8c06-5e7ead236e1f',
    user_id: 'usr-test-1',
    sku: 'OP-260727-RPX6',
    item_name: 'Bill Ranford Signed Puck',
    status: 'Listed',
    listing_status: 'Active',
    ebay_listing_id: '336816268836',
    ebay_offer_id: '426196894099',
    ebay_inventory_sku: 'OP-260727-RPX6',
    current_list_price: 69.99,
    buyer_shipping_cost: 6.95,
    quantity: 1,
    item_condition: 'New',
    cert_number: 'COJO123',
    authenticator: 'COJO',
    attributes: JSON.stringify({
      ebay_title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
      ebay_description: OUTPOST_6138,
      ebay_aspects: {
        Sport: ['Hockey-NHL'],
        Team: ['Edmonton Oilers'],
        'Player/Athlete': ['Bill Ranford']
      },
      category_id: '261068'
    }),
    ...overrides
  };
}

function makeLiveState({ description = EBAY_10340, aspects = null } = {}) {
  return {
    liveInventory: {
      sku: 'OP-260727-RPX6',
      condition: 'NEW',
      product: {
        title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
        description,
        aspects: aspects || {
          Sport: ['Hockey-NHL'],
          Team: ['Edmonton Oilers']
        },
        imageUrls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg']
      },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    },
    liveOffer: {
      offerId: '426196894099',
      sku: 'OP-260727-RPX6',
      categoryId: '261068',
      status: 'PUBLISHED',
      availableQuantity: 1,
      listingDescription: description,
      pricingSummary: { price: { value: '69.99', currency: 'USD' } },
      listing: { listingId: '336816268836', listingStatus: 'ACTIVE', soldQuantity: 0 }
    }
  };
}

const dummyEnv = {
  DB: null,
  JWT_SECRET: 'test-jwt-secret-desc-drift-32-bytes-ok!!!!'
};

describe('Description push drift fix', () => {
  test('canonicalizes description_html alias and validates conflicts', () => {
    assert.equal(canonicalizeSyncFieldName('description_html'), 'description');

    const viaAlias = extractPushPatchFromBody({
      patch: { description_html: OUTPOST_6138 }
    });
    assert.equal(viaAlias.ok, true);
    assert.equal(viaAlias.patch.description, OUTPOST_6138);

    const viaCanon = extractPushPatchFromBody({
      patch: { description: OUTPOST_6138 }
    });
    assert.equal(viaCanon.ok, true);
    assert.equal(viaCanon.patch.description, OUTPOST_6138);

    const conflict = extractPushPatchFromBody({
      patch: { description: '<div>A</div>', description_html: '<div>B</div>' }
    });
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /Conflicting values/);

    const withReplace = extractPushPatchFromBody({
      patch: { description_html: '<div>A</div>', description_replace: [{ find: 'A', replace: 'B' }] }
    });
    assert.equal(withReplace.ok, false);
    assert.match(withReplace.error, /not both/);
  });

  test('ListingCopyModal emits canonical description key in pushPatch', () => {
    const src = fs.readFileSync(path.join(outpostRoot, 'src/components/ListingCopyModal.jsx'), 'utf8');
    assert.match(src, /buildPushPatch:\s*\([^)]*\)\s*=>[\s\S]*?\bdescription:\s*sanitizedHtml\b/);
    assert.doesNotMatch(src, /buildPushPatch:\s*\(\)\s*=>\s*\(\{[\s\S]*?\bdescription_html:\s*sanitizedHtml\b/);
    assert.equal(src.includes('\u2014'), false, 'ListingCopyModal.jsx must not contain em dashes');
  });

  test('buildPushPreview flags 6,138 vs 10,340 char description changed=true for description, description_html, and implicit push', async () => {
    const item = makeItemFixture();
    const { liveInventory, liveOffer } = makeLiveState({ description: EBAY_10340 });

    const cases = [
      {
        name: 'explicit description',
        patch: extractPushPatchFromBody({
          patch: {
            title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
            description: OUTPOST_6138,
            aspects: { 'Player/Athlete': ['Bill Ranford'] }
          }
        }).patch
      },
      {
        name: 'explicit description_html alias',
        patch: extractPushPatchFromBody({
          patch: {
            title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
            description_html: OUTPOST_6138,
            aspects: { 'Player/Athlete': ['Bill Ranford'] }
          }
        }).patch
      },
      {
        name: 'implicit empty patch',
        patch: {}
      }
    ];

    for (const tc of cases) {
      const preview = await buildPushPreview({
        env: dummyEnv,
        userId: 'usr-test-1',
        actor: 'ui',
        item,
        liveInventory,
        liveOffer,
        patch: tc.patch
      });

      const descField = preview.fields.find(f => f.field === 'description');
      const aspField = preview.fields.find(f => f.field === 'aspects');
      assert.ok(descField, `${tc.name}: description field must exist`);
      assert.equal(descField.changed, true, `${tc.name}: description must have changed=true`);
      // AI-008 Issue 6: 10,340 -> 6,138 plain-text drop triggers material downgrade guard (default unchecked)
      assert.equal(descField.default_selected, false, `${tc.name}: description must default unchecked on material downgrade`);
      assert.ok(preview.warnings.some(w => w.code === 'DESCRIPTION_MATERIAL_DOWNGRADE'), `${tc.name}: expected DESCRIPTION_MATERIAL_DOWNGRADE warning`);
      assert.ok(preview.changed_fields.some(f => f.field === 'description'), `${tc.name}: description must be in changed_fields`);
      assert.ok(!preview.unchanged_fields.some(f => f.field === 'description'), `${tc.name}: description must not be in unchanged_fields`);
      assert.equal(aspField.changed, true, `${tc.name}: aspects must have changed=true`);
      assert.equal(preview.changed_count, 2, `${tc.name}: expected 2 changed fields`);
      assert.equal(preview.no_changes, false);

      // Protected fields stay unselected by default
      for (const prot of ['current_list_price', 'quantity', 'buyer_shipping_cost', 'image_urls']) {
        const pf = preview.fields.find(f => f.field === prot);
        assert.equal(pf?.default_selected, false, `${tc.name}: protected field ${prot} must stay unchecked`);
      }

      const headline = buildDynamicSyncHeaderSummary({
        direction: 'push',
        listingId: '336816268836',
        selectedFields: ['description', 'aspects'],
        changedFields: preview.changed_fields
      });
      assert.equal(headline, 'Push to eBay: 2 fields (Description, Item Specifics (Aspects)) on listing 336816268836 will change.');
    }
  });

  test('normalization equivalence ignores entities and whitespace while preserving baseline hash semantics', async () => {
    const a = '<div>  Bill&nbsp;&amp;\n  Ranford&#39;s   &quot;Puck&quot;  </div>\r\n  <p>Oilers</p>';
    const b = '<div>Bill & Ranford\'s "Puck"</div><p>Oilers</p>';
    assert.equal(normalizeDescriptionForSnapshot(a), normalizeDescriptionForSnapshot(b));
    assert.equal(valuesEqualNormalized('description', a, b), true);

    // Explicit push preview agrees with normalization (no false diff on whitespace/entity-only changes)
    const item = makeItemFixture({
      attributes: JSON.stringify({
        ebay_title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
        ebay_description: a,
        ebay_aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
        category_id: '261068'
      })
    });
    const { liveInventory, liveOffer } = makeLiveState({
      description: b,
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] }
    });
    const preview = await buildPushPreview({
      env: dummyEnv,
      userId: 'usr-test-1',
      actor: 'ui',
      item,
      liveInventory,
      liveOffer,
      patch: { description: a }
    });
    assert.equal(preview.changed_fields.length, 0);
    assert.equal(preview.no_changes, true);
    const headline = buildDynamicSyncHeaderSummary({
      direction: 'push',
      listingId: '336816268836',
      selectedFields: preview.selected_fields_default,
      changedFields: preview.changed_fields
    });
    assert.equal(headline, 'Push to eBay: Already in sync - 0 field differences on listing 336816268836.');

    // Baseline hash semantics preserved: distinct raw template attributes (typeof, attr order) stay distinct
    const withTypeof = '<div typeof="Product" style="color:#111;"><p>Hello</p></div>';
    const withoutTypeof = '<div style="color:#111;"><p>Hello</p></div>';
    assert.equal(valuesEqualNormalized('description', withTypeof, withoutTypeof), false);

    const attrOrderA = '<div class="a" style="color:#111;"><p>Hello</p></div>';
    const attrOrderB = '<div style="color:#111;" class="a"><p>Hello</p></div>';
    assert.equal(valuesEqualNormalized('description', attrOrderA, attrOrderB), false);

    // 6,138 vs 10,340 char template shape always differs
    assert.equal(valuesEqualNormalized('description', OUTPOST_6138, EBAY_10340), false);
  });

  test('compareThreeWay classifies description drift as push_available or conflict', async () => {
    const baseState = {
      title: 'Bill Ranford Signed Edmonton Oilers Hockey Puck SC 88 90',
      description: EBAY_10340,
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
      category_id: '261068',
      condition: 'NEW',
      current_list_price: 69.99,
      quantity: 1,
      image_urls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg'],
      listing_status: 'active',
      cert_number: 'COJO123',
      authenticator: 'COJO'
    };
    const baseline = await buildSideSnapshot(baseState);
    const snapshotRow = {
      ebay_listing_id: '336816268836',
      ebay_inventory_sku: 'OP-260727-RPX6',
      outpost_snapshot_json: JSON.stringify(baseline.snapshot),
      ebay_snapshot_json: JSON.stringify(baseline.snapshot),
      outpost_field_hashes_json: JSON.stringify(baseline.fieldHashes),
      ebay_field_hashes_json: JSON.stringify(baseline.fieldHashes)
    };
    const item = makeItemFixture();

    const pushRes = await compareThreeWay(
      snapshotRow,
      item,
      { ...baseState, description: OUTPOST_6138 },
      baseState
    );
    assert.equal(pushRes.outcome, 'push_available');
    assert.deepEqual(pushRes.field_summary.push_fields, ['description']);

    const conflictRes = await compareThreeWay(
      snapshotRow,
      item,
      { ...baseState, description: OUTPOST_6138 },
      { ...baseState, description: `${EBAY_10340}<p>Edited on eBay</p>` }
    );
    assert.equal(conflictRes.outcome, 'conflict');
    assert.deepEqual(conflictRes.field_summary.conflict_fields, ['description']);
  });

  test('computeDescriptionSyncStatus matches normalized baseline equality', () => {
    const item = makeItemFixture();
    const differs = computeDescriptionSyncStatus(
      item,
      { description: EBAY_10340 },
      { last_advanced_at: '2026-12-26 15:36:47' }
    );
    assert.equal(differs.status, 'differs');
    assert.equal(differs.outpost_length, 6138);
    assert.equal(differs.ebay_length, 10340);

    const inSync = computeDescriptionSyncStatus(
      item,
      { description: OUTPOST_6138.replace(/></g, '>\n<') },
      { last_advanced_at: '2026-12-26 16:00:00' }
    );
    assert.equal(inSync.status, 'in_sync');

    const unknown = computeDescriptionSyncStatus(item, null, null);
    assert.equal(unknown.status, 'unknown');
  });

  test('SSR renders description drift indicators across Details, Readiness, and Listing tabs', async () => {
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
      const { EditTabDetails } = await vite.ssrLoadModule('/src/components/edit/EditTabDetails.jsx');
      const { CompletenessBreakdownCard } = await vite.ssrLoadModule('/src/components/comps/CompletenessBreakdownCard.jsx');
      const { EditTabFinancials } = await vite.ssrLoadModule('/src/components/edit/EditTabFinancials.jsx');

      const item = makeItemFixture();
      const form = {
        ...item,
        platform: 'eBay',
        ebay_listing_id: '336816268836',
        ebay_offer_id: '426196894099',
        current_list_price: '69.99',
        est_shipping_cost: '6.95',
        target_margin_pct: '20',
        platform_fee_pct: '13.25',
        platform_flat_fee: '0.40'
      };
      const completeness = {
        score: 90,
        grade: 'Excellent',
        max_raw_points: 100,
        categories: [
          { key: 'description', label: 'Description', earned: 10, max: 10, deductions: [] }
        ],
        ops_checklist: { storage_location_enabled: true, storage_location_set: true },
        photo_count: 4,
        photo_source: 'ebay_snapshot'
      };

      const detailsDiffers = renderToString(
        React.createElement(EditTabDetails, {
          form,
          updateField: () => {},
          allCategories: [],
          item,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 },
          onReviewPush: () => {}
        })
      );
      assert.ok(detailsDiffers.includes('Differs from eBay'));
      assert.ok(detailsDiffers.includes('Review push'));

      const stripComments = (s) => s.replace(/<!--\s*-->/g, '');
      const readinessDiffers = stripComments(renderToString(
        React.createElement(CompletenessBreakdownCard, {
          completeness,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 }
        })
      ));
      assert.ok(readinessDiffers.includes('Differs from eBay'));
      assert.ok(readinessDiffers.includes('10/10'), 'Description completeness score must remain 10/10');

      const readinessInSync = stripComments(renderToString(
        React.createElement(CompletenessBreakdownCard, {
          completeness,
          descriptionSync: { status: 'in_sync', outpost_length: 6138, ebay_length: 6138 }
        })
      ));
      assert.ok(readinessInSync.includes('In sync'));
      assert.ok(readinessInSync.includes('10/10'));

      const listingDiffers = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'differs', outpost_length: 6138, ebay_length: 10340 },
          onReviewPush: () => {}
        })
      ));
      assert.ok(listingDiffers.includes('Differs from eBay'));
      assert.ok(listingDiffers.includes('Review push'));

      const listingInSync = stripComments(renderToString(
        React.createElement(EditTabFinancials, {
          section: 'listing',
          form,
          updateField: () => {},
          item,
          descriptionSync: { status: 'in_sync', outpost_length: 6138, ebay_length: 6138 },
          onReviewPush: () => {}
        })
      ));
      assert.ok(listingInSync.includes('In sync'));
      assert.ok(listingInSync.includes('Review push'));
    } finally {
      await vite.close();
    }
  });
});
