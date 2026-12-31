import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

import {
  analyzeTitleTokenChanges,
  classifySemanticAspectRemovals,
  evaluateExtractionConflicts,
  isVagueDimensionValue,
  cleanDimensionValue,
  isContainerClaim,
  hasContainerPhotoEvidence,
  deriveSignatureLocationFromItemType,
  isBlankSyncFieldValue
} from '../src/utils/aiGuardrails.js';
import {
  applyExtractionToForm,
  computeFillBlankPlan,
  buildItemPayloadFromForm
} from '../src/utils/itemFormMapper.js';
import {
  buildPushPreview,
  buildPullPreview
} from '../functions/utils/syncPreview.js';
import { executeReconcileInventory } from '../functions/api/ebay/reconcile-inventory.js';
import { buildSnapshotPair } from '../functions/utils/syncSnapshot.js';
import { normalizeExtractedItemPayload } from '../functions/utils/extractionNormalizer.js';

const SECRET = 'test-secret-ai-005-coldplay-guardrails-123456';

function makeMockDb(items = [], snapshots = []) {
  return {
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async first() {
          if (sql.includes('FROM auction_items')) return items[0] || null;
          return null;
        },
        async all() {
          if (sql.includes('FROM ebay_sync_snapshots')) return { results: snapshots };
          if (sql.includes('SELECT * FROM auction_items')) return { results: items };
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    }
  };
}

function makeColdplayItem(overrides = {}, attrOverrides = {}) {
  const attrs = {
    ebay_title: 'Coldplay Signed Framed Moon Music CD Insert Display COA',
    ebay_description: '<p>Signed Coldplay Moon Music CD Insert framed display with COA CS95525.</p>',
    brand: 'Parlophone',
    team_or_band: 'Coldplay',
    sport_genre: 'Music',
    framing_status: 'Framed Display',
    album_title: 'Moon Music',
    item_subtype: 'CD Insert',
    signature_location: 'CD Insert',
    media_format: 'CD Insert',
    ...attrOverrides
  };
  return {
    id: 'item-coldplay-mgup',
    user_id: 'usr-1',
    sku: 'OP-261116-MGUP',
    item_name: 'Coldplay Signed Framed Moon Music CD Insert Display COA',
    status: 'Listed',
    listing_status: 'Active',
    category: 'CD / Vinyl',
    item_type: 'autographed_music_media',
    sport_genre: 'Music',
    team_or_band: 'Coldplay',
    athlete_person: 'Coldplay',
    brand: 'Parlophone',
    authenticator: 'PSA',
    cert_number: 'CS95525',
    cert_verified: 1,
    condition_notes: '',
    current_list_price: 249.99,
    quantity: 1,
    ebay_listing_id: '336999000111',
    ebay_offer_id: 'offer-coldplay-mgup',
    ebay_inventory_sku: 'OP-261116-MGUP',
    attributes: JSON.stringify(attrs),
    ...overrides
  };
}

function makeColdplayLiveInventory(overrides = {}) {
  return {
    sku: 'OP-261116-MGUP',
    condition: 'USED_EXCELLENT',
    conditionDescription: 'Minor frame edge wear on back corner.',
    product: {
      title: 'Coldplay Signed Framed Moon Music CD Insert Display COA',
      description: '<p>Signed Coldplay Moon Music CD Insert framed display with COA CS95525.</p>',
      aspects: {
        Sport: ['Music'],
        Team: ['Coldplay'],
        Brand: ['Parlophone']
      }
    },
    availability: { shipToLocationAvailability: { quantity: 1 } },
    ...overrides
  };
}

function makeColdplayLiveOffer(overrides = {}) {
  return {
    offerId: 'offer-coldplay-mgup',
    sku: 'OP-261116-MGUP',
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    categoryId: '176985',
    availableQuantity: 1,
    pricingSummary: { price: { value: '249.99', currency: 'USD' } },
    listingDescription: '<p>Signed Coldplay Moon Music CD Insert framed display with COA CS95525.</p>',
    listing: { listingId: '336999000111', listingStatus: 'ACTIVE', soldQuantity: 0 },
    ...overrides
  };
}

async function makeSnapshotFor(item, liveInv) {
  const attrs = JSON.parse(item.attributes);
  const base = {
    title: attrs.ebay_title || item.item_name,
    description: attrs.ebay_description || '',
    condition_description: liveInv.conditionDescription || '',
    aspects: liveInv.product.aspects,
    category_id: '176985',
    condition: 'USED_EXCELLENT',
    current_list_price: item.current_list_price,
    quantity: item.quantity,
    image_urls: [],
    listing_status: 'Active'
  };
  const pair = await buildSnapshotPair(base, base);
  return {
    user_id: 'usr-1',
    item_id: item.id,
    ebay_listing_id: item.ebay_listing_id,
    ebay_offer_id: item.ebay_offer_id,
    ebay_inventory_sku: item.ebay_inventory_sku,
    outpost_snapshot_json: JSON.stringify(pair.outpost_snapshot),
    ebay_snapshot_json: JSON.stringify(pair.ebay_snapshot),
    outpost_field_hashes_json: JSON.stringify(pair.outpost_field_hashes),
    ebay_field_hashes_json: JSON.stringify(pair.ebay_field_hashes),
    outpost_hash: pair.outpost_hash,
    ebay_hash: pair.ebay_hash,
    baseline_established_at: '2026-12-26 12:00:00',
    last_advanced_at: '2026-12-26 12:00:00'
  };
}

describe('AI-005: Coldplay pilot guardrail gaps (OP-261116-MGUP)', () => {
  it('AT1: Coldplay title replay flags all dropped tokens plus signed-medium change hard warning and WorkspaceAiPanel ack gate', async () => {
    const oldTitle = 'Coldplay Signed Framed Moon Music CD Insert Display COA';
    const proposedTitle = 'Signed Coldplay CD';
    const record = {
      framing_status: 'Framed Display',
      album_title: 'Moon Music',
      item_subtype: 'CD Insert',
      signature_location: 'CD Insert',
      category: 'CD / Vinyl',
      cert_number: 'CS95525'
    };

    const diff = analyzeTitleTokenChanges(oldTitle, proposedTitle, record);
    assert.equal(diff.changed, true);
    assert.equal(diff.has_warnings, true);
    assert.equal(diff.signed_medium_changed, true);
    assert.equal(diff.requires_acknowledgement, true);

    const droppedLower = diff.dropped_tokens.map(t => t.toLowerCase());
    assert.ok(droppedLower.includes('framed'), `expected framed in ${JSON.stringify(diff.dropped_tokens)}`);
    assert.ok(droppedLower.includes('moon music'), `expected Moon Music in ${JSON.stringify(diff.dropped_tokens)}`);
    assert.ok(droppedLower.includes('insert') || droppedLower.includes('cd insert'), `expected insert in ${JSON.stringify(diff.dropped_tokens)}`);
    assert.ok(droppedLower.includes('display'), `expected display in ${JSON.stringify(diff.dropped_tokens)}`);
    assert.ok(droppedLower.includes('coa'), `expected COA in ${JSON.stringify(diff.dropped_tokens)}`);

    const medWarn = diff.warnings.find(w => w.code === 'TITLE_SIGNED_MEDIUM_CHANGED');
    assert.ok(medWarn);
    assert.equal(medWarn.severity, 'hard_warning');
    assert.equal(medWarn.from_medium, 'insert');
    assert.equal(medWarn.to_medium, 'cd');
    assert.equal(medWarn.requires_acknowledgement, true);
    assert.ok(diff.blocking_conflicts.some(b => b.code === 'TITLE_SIGNED_MEDIUM_CHANGED'));

    // SSR WorkspaceAiPanel renders acknowledgement checkbox and disables Apply button
    const vite = await createServer({
      root: process.cwd(),
      configFile: false,
      server: { middlewareMode: true, ws: false },
      appType: 'custom',
      logLevel: 'error',
      ssr: { external: ['react', 'react-dom', 'react-dom/server'] }
    });
    try {
      const { WorkspaceAiPanel } = await vite.ssrLoadModule('/src/components/listing/WorkspaceAiPanel.jsx');
      const html = renderToStaticMarkup(React.createElement(WorkspaceAiPanel, {
        isOpen: true,
        onClose: () => {},
        selectedScope: 'full_optimize',
        onSelectScope: () => {},
        activePlatform: 'ebay',
        pendingProposal: {
          scope: 'full_optimize',
          platform: 'ebay',
          diffs: [{ field: 'channel_title', label: 'eBay Title', before: oldTitle, after: proposedTitle, isHtml: false }],
          title_token_diff: diff,
          ignored_out_of_scope_fields: [],
          clamped_fields: [],
          semantic_warnings: [],
          specs_notices: []
        },
        onApplyProposal: () => {},
        onDiscardProposal: () => {}
      }));
      assert.match(html, /data-testid="workspace-ai-title-ack"/);
      assert.match(html, /Dropped tokens:/);
      assert.match(html, /disabled=""[^>]*>.*Apply 1 Change/s);
    } finally {
      await vite.close();
    }
  });

  it('AT2: Coldplay aspects replay emits Genre and Band, removes Sport and Team identically in sync-preview and Reconcile; sports untouched', async () => {
    const coldplay = makeColdplayItem();
    const liveInv = makeColdplayLiveInventory();
    const liveOffer = makeColdplayLiveOffer();
    const snap = await makeSnapshotFor(coldplay, liveInv);

    // 1. sync-preview (buildPushPreview)
    const preview = await buildPushPreview({
      env: { DB: makeMockDb([coldplay], [snap]), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: coldplay,
      liveInventory: liveInv,
      liveOffer,
      patch: {}
    });

    assert.deepEqual(preview.aspects_merged.Genre, ['Music']);
    assert.deepEqual(preview.aspects_merged.Band, ['Coldplay']);
    assert.equal('Sport' in preview.aspects_merged, false);
    assert.equal('Team' in preview.aspects_merged, false);
    assert.deepEqual(preview.classification.semantic_removals, ['Sport', 'Team']);
    const aspectsField = preview.fields.find(f => f.field === 'aspects');
    assert.equal(aspectsField.default_selected, true);
    assert.ok(preview.classification.safe_additions.some(a => a.field === 'aspects' && a.aspect === 'Genre'));
    assert.ok(preview.classification.safe_additions.some(a => a.field === 'aspects' && a.aspect === 'Band'));

    // 2. Reconcile (executeReconcileInventory)
    const canonical = {
      fetchedAt: '2026-12-26T20:00:00Z',
      stats: { subrequests: 0 },
      rawByListingId: new Map([
        [coldplay.ebay_listing_id, { liveInventory: liveInv, liveOffer, activeListing: { listing_id: coldplay.ebay_listing_id, status: 'Active' }, offerError: null }]
      ]),
      rawBySku: new Map()
    };
    const rec = await executeReconcileInventory(
      { DB: makeMockDb([coldplay], [snap]), JWT_SECRET: SECRET },
      'usr-1',
      { preloadedCanonical: canonical, preloadedOrders: [] }
    );
    assert.equal(rec.httpStatus, 200);
    const recRow = Object.values(rec.body.groups).flat().find(r => r.item_id === coldplay.id);
    assert.ok(recRow);
    assert.deepEqual(recRow.field_summary.classification.semantic_removals, ['Sport', 'Team']);
    assert.deepEqual(recRow.diff.classification.semantic_removals, preview.classification.semantic_removals);

    // 3. Sports item untouched
    const sportsRes = classifySemanticAspectRemovals({
      liveAspects: { Sport: ['Basketball'], Team: ['Phoenix Suns'] },
      outpostAspects: { Sport: ['Basketball'], Team: ['Phoenix Suns'] },
      item: { item_name: 'Grayson Allen Signed Suns Jersey', sport_genre: 'Basketball' },
      attrs: { team_or_band: 'Phoenix Suns' }
    });
    assert.deepEqual(sportsRes.semantic_removals, []);
    assert.deepEqual(sportsRes.cleanedAspects, { Sport: ['Basketball'], Team: ['Phoenix Suns'] });
  });

  it('AT3: Blank-overwrite guard prevents default-selecting blank description/title/aspects, and condition_description uses the known non-persistence plain note only', async () => {
    assert.equal(isBlankSyncFieldValue('condition_description', ''), true);
    assert.equal(isBlankSyncFieldValue('aspects', {}), true);
    assert.equal(isBlankSyncFieldValue('title', 'Coldplay'), false);

    // 1. Push preview with blank condition_description vs non-blank eBay
    const blankItem = makeColdplayItem({ condition_notes: '' });
    const liveInv = makeColdplayLiveInventory({ conditionDescription: 'Minor frame edge wear.' });
    const liveOffer = makeColdplayLiveOffer();

    const blankPush = await buildPushPreview({
      env: { DB: makeMockDb([blankItem]), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: blankItem,
      liveInventory: liveInv,
      liveOffer,
      patch: { condition_description: '' }
    });
    const cdBlankField = blankPush.fields.find(f => f.field === 'condition_description');
    assert.ok(cdBlankField);
    assert.equal(cdBlankField.default_selected, false);
    assert.equal(blankPush.warnings.some(w => w.code === 'BLANK_OVERWRITE' && w.field === 'condition_description'), false);
    assert.equal(blankPush.classification.warnings.some(w => w.code === 'BLANK_OVERWRITE' && w.field === 'condition_description'), false);
    assert.ok(blankPush.warnings.some(w => w.code === 'CONDITION_DESCRIPTION_KNOWN_NON_PERSISTENCE'));

    // 2. Push preview with non-blank Outpost condition_description still default-selects
    const filledItem = makeColdplayItem({ condition_notes: 'Excellent framed condition.' });
    const filledPush = await buildPushPreview({
      env: { DB: makeMockDb([filledItem]), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: filledItem,
      liveInventory: liveInv,
      liveOffer,
      patch: { condition_description: 'Excellent framed condition.' }
    });
    const cdFilledField = filledPush.fields.find(f => f.field === 'condition_description');
    assert.equal(cdFilledField.default_selected, true);
    assert.equal(filledPush.warnings.some(w => w.code === 'BLANK_OVERWRITE'), false);

    // 3. Pull preview mirror: blank eBay condition_description vs non-blank Outpost
    const pullPreview = await buildPullPreview({
      env: { DB: makeMockDb([filledItem]), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item: filledItem,
      liveInventory: makeColdplayLiveInventory({ conditionDescription: '' }),
      liveOffer
    });
    const cdPullField = pullPreview.fields.find(f => f.field === 'condition_description');
    assert.ok(cdPullField);
    assert.equal(cdPullField.default_selected, false);
    assert.equal(pullPreview.warnings.some(w => w.code === 'BLANK_OVERWRITE' && w.field === 'condition_description'), false);
    assert.ok(pullPreview.condition_description_note);
  });

  it('AT4: Extraction conflict flags Brand Parlophone->Coldplay as SEMANTIC_BRAND_IS_ARTIST and Music->Alternative Rock as SEMANTIC_GENRE_CHANGE', () => {
    const report = evaluateExtractionConflicts({
      record: {
        brand: 'Parlophone',
        sport_genre: 'Music',
        team_or_band: 'Coldplay',
        athlete_person: 'Coldplay'
      },
      extracted: {
        brand: 'Coldplay',
        sport_genre: 'Alternative Rock',
        team_or_band: 'Coldplay'
      }
    });

    const brandConflict = report.conflicts.find(c => c.field === 'brand');
    assert.ok(brandConflict);
    assert.equal(brandConflict.status, 'conflict');
    assert.ok(brandConflict.semantic_flags.some(sf => sf.code === 'SEMANTIC_BRAND_IS_ARTIST'));

    const genreConflict = report.conflicts.find(c => c.field === 'sport_genre');
    assert.ok(genreConflict);
    assert.equal(genreConflict.status, 'conflict');
    const genreFlag = genreConflict.semantic_flags.find(sf => sf.code === 'SEMANTIC_GENRE_CHANGE');
    assert.ok(genreFlag);
    assert.equal(genreFlag.current_value, 'Music');
    assert.equal(genreFlag.proposed_value, 'Alternative Rock');
    assert.match(genreFlag.message, /Music.*Alternative Rock/);
    assert.equal(report.semanticFlaggedConflicts.length, 2);
  });

  it('AT5: Fill Blank counts agree with specs expansion; vague dimensions omitted; container claims require evidence; CD Insert derived', () => {
    assert.equal(isVagueDimensionValue('Custom'), true);
    assert.equal(isVagueDimensionValue('Custom Display'), true);
    assert.equal(isVagueDimensionValue('N/A'), true);
    assert.equal(cleanDimensionValue('Custom'), '');
    assert.equal(cleanDimensionValue('8x10'), '8x10');
    assert.equal(isContainerClaim('Jewel Case + CD'), true);
    assert.equal(hasContainerPhotoEvidence('Jewel Case + CD', {}, ['front', 'back']), false);
    assert.equal(hasContainerPhotoEvidence('Jewel Case + CD', {}, ['front', 'jewel_case']), true);
    assert.equal(deriveSignatureLocationFromItemType('Album Cover', { specs: { 'Item Type': 'CD Insert' } }), 'CD Insert');

    const form = {
      item_name: 'Coldplay Signed Moon Music CD Insert',
      category: 'CD / Vinyl',
      item_type: 'autographed_music_media',
      sport_genre: 'Music',
      team_or_band: 'Coldplay',
      brand: 'Parlophone',
      authenticator: 'PSA',
      cert_number: 'CS95525',
      cert_verified: true,
      dimensions: '',
      media_format: '',
      signature_location: '',
      ink_color: '',
      specs: ''
    };
    const extracted = {
      title: 'Coldplay Signed Moon Music CD Insert',
      category: 'CD / Vinyl',
      item_type: 'autographed_music_media',
      dimensions: 'Custom',
      media_format: 'Jewel Case + CD',
      signature_location: 'Album Cover',
      ink_color: 'Silver Paint Pen',
      specs: {
        'Item Type': 'CD Insert',
        'Ink Color': 'Silver Paint Pen'
      },
      coverage: {
        inspected_photo_types: ['front', 'back', 'auth_sticker'],
        auth_photo_inspected: true
      }
    };

    const plan = computeFillBlankPlan(form, extracted);
    const applied = applyExtractionToForm(form, extracted, { overwrite: false });
    const highlightedCount = new Set(applied.appliedKeys).size;

    assert.equal(plan.appliedKeys.length, applied.appliedKeys.length);
    assert.equal(applied.appliedKeys.length, highlightedCount);
    assert.equal('dimensions' in applied.patch, false);
    assert.ok(applied.unmeasuredFields.some(u => u.field === 'dimensions'));
    assert.equal('media_format' in applied.patch, false);
    assert.equal(applied.patch.signature_location, 'CD Insert');

    // buildItemPayloadFromForm never saves vague dimensions
    assert.equal(buildItemPayloadFromForm({ dimensions: 'Custom' }).dimensions, null);
    assert.equal(buildItemPayloadFromForm({ frame_dimensions: 'Unknown' }).frame_dimensions, null);

    // normalizeExtractedItemPayload also strips vague dimensions and derives CD Insert
    const norm = normalizeExtractedItemPayload({
      category: 'CD / Vinyl',
      title: 'Coldplay Signed Moon Music CD Insert',
      dimensions: 'Custom Display',
      signature_location: 'Album Cover',
      specs: { 'Item Type': 'CD Insert' }
    });
    assert.equal(norm.dimensions, '');
    assert.equal(norm.signature_location, 'CD Insert');

    // Container claim IS accepted when photo evidence includes jewel_case
    const withEvidence = applyExtractionToForm(form, {
      ...extracted,
      coverage: { inspected_photo_types: ['front', 'jewel_case'], auth_photo_inspected: true }
    }, { overwrite: false });
    assert.equal(withEvidence.patch.media_format, 'Jewel Case + CD');
  });

  it('AT6: Price is never auto-applied on implicit push preview', async () => {
    const item = makeColdplayItem({ current_list_price: 299.99 });
    const liveInv = makeColdplayLiveInventory();
    const liveOffer = makeColdplayLiveOffer({
      pricingSummary: { price: { value: '249.99', currency: 'USD' } }
    });
    const preview = await buildPushPreview({
      env: { DB: makeMockDb([item]), JWT_SECRET: SECRET },
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory: liveInv,
      liveOffer,
      patch: {}
    });
    const priceField = preview.fields.find(f => f.field === 'current_list_price');
    assert.equal(priceField.changed, true);
    assert.equal(priceField.default_selected, false);
    assert.equal(preview.selected_fields_default.includes('current_list_price'), false);
  });
});
