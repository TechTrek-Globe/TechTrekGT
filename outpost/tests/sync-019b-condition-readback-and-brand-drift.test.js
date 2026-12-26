import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPushPreview,
  buildPullPreview,
  buildOutpostComparableState,
  executePushWrite
} from '../functions/utils/syncPreview.js';
import {
  stripPlaceholderBrandFromDescription,
  isPlaceholderBrandValue,
  buildSideSnapshot,
  compareThreeWay,
  computeDescriptionSyncStatus
} from '../functions/utils/syncSnapshot.js';

function makeMockDb() {
  const auditRows = [];
  const snapshots = new Map();
  const items = new Map();

  function makeStmt(sql, bound = []) {
    return {
      _sql: sql,
      _bound: bound,
      bind(...args) {
        return makeStmt(sql, args);
      },
      async run() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO sync_audit')) {
          // columns match buildAuditStatement order; parse key values by finding phase/result/json
          const row = { sql: s, bound };
          // Capture outcome/intent fields robustly via positional inspection
          // Keep full bound array so assertions can check result & ebay_error_json
          auditRows.push(row);
        }
        return { success: true, meta: { changes: 1 } };
      },
      async first() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM ebay_sync_snapshots')) {
          return snapshots.get(bound[0]) || null;
        }
        if (s.includes('FROM sync_audit')) {
          return null;
        }
        if (s.includes('FROM auction_items')) {
          return items.get(bound[0]) || null;
        }
        return null;
      },
      async all() {
        return { results: [] };
      }
    };
  }

  return {
    auditRows,
    snapshots,
    items,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      const results = [];
      for (const st of stmts) {
        results.push(await st.run());
      }
      return results;
    }
  };
}

function makeEnv(db) {
  return {
    DB: db,
    JWT_SECRET: 'test-secret-sync-019b-unit-key-1234567890'
  };
}

function makeItem(overrides = {}) {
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
    current_list_price: 75,
    buyer_shipping_cost: 6.95,
    quantity: 1,
    condition_notes: 'Excellent condition hand-signed memorabilia piece featuring a clean autograph',
    attributes: JSON.stringify({
      ebay_title: 'Bill Ranford Signed Oilers Logo Hockey Puck',
      ebay_description: [
        '<div>',
        '  <ul>',
        '    <li><strong>Sport / Category:</strong> Hockey</li>',
        '    <li><strong>Brand:</strong> Unbranded</li>',
        '    <li><strong>Item Type:</strong> Puck (Logo Hockey Puck)</li>',
        '  </ul>',
        '</div>'
      ].join('\n'),
      ebay_aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
      category_id: '27286'
    }),
    ...overrides
  };
}

function makeLiveInventory(overrides = {}) {
  return {
    sku: 'OP-260727-RPX6',
    condition: 'USED_EXCELLENT',
    conditionDescription: '',
    product: {
      title: 'Bill Ranford Signed Oilers Logo Hockey Puck',
      description: [
        '<div>',
        '  <ul>',
        '    <li><strong>Sport / Category:</strong> Hockey</li>',
        '    <li><strong>Brand:</strong> Unbranded</li>',
        '    <li><strong>Item Type:</strong> Puck (Logo Hockey Puck)</li>',
        '  </ul>',
        '</div>'
      ].join('\n'),
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
      imageUrls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg']
    },
    availability: { shipToLocationAvailability: { quantity: 1 } },
    ...overrides
  };
}

function makeLiveOffer(overrides = {}) {
  return {
    offerId: '426253881011',
    sku: 'OP-260727-RPX6',
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    categoryId: '27286',
    availableQuantity: 1,
    pricingSummary: { price: { currency: 'USD', value: '75.00' } },
    listingDescription: [
      '<div>',
      '  <ul>',
      '    <li><strong>Sport / Category:</strong> Hockey</li>',
      '    <li><strong>Brand:</strong> Unbranded</li>',
      '    <li><strong>Item Type:</strong> Puck (Logo Hockey Puck)</li>',
      '  </ul>',
      '</div>'
    ].join('\n'),
    listing: {
      listingId: '336816268836',
      listingStatus: 'ACTIVE',
      soldQuantity: 0
    },
    ...overrides
  };
}

describe('SYNC-019b condition_description read-back verification and Brand placeholder drift', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('condition_description round-trips cleanly when eBay persists the written value', async () => {
    const db = makeMockDb();
    const env = makeEnv(db);
    const item = makeItem();
    const liveInventory = makeLiveInventory({ condition: 'USED_EXCELLENT', conditionDescription: '' });
    const liveOffer = makeLiveOffer();
    const proposedCondDesc = item.condition_notes;

    let writtenCondDesc = '';
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'PUT' && u.includes('/sell/inventory/v1/inventory_item/')) {
        const body = JSON.parse(init.body || '{}');
        writtenCondDesc = body.conditionDescription || '';
        return new Response(null, { status: 204 });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/inventory_item/')) {
        return new Response(JSON.stringify({
          ...liveInventory,
          conditionDescription: writtenCondDesc
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [liveOffer] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const preview = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      patch: { condition_description: proposedCondDesc }
    });
    assert.ok(Array.isArray(preview.fields));
    const cdField = preview.fields.find(f => f.field === 'condition_description');
    assert.ok(cdField);
    assert.equal(cdField.changed, true);
    assert.equal(cdField.default_selected, true);

    const res = await executePushWrite({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      accessToken: 'test-token',
      ebayListingId: item.ebay_listing_id,
      ebayOfferId: item.ebay_offer_id,
      ebayInventorySku: item.ebay_inventory_sku,
      patch: { condition_description: proposedCondDesc },
      selectedFields: ['condition_description'],
      previewToken: preview.preview_token,
      payloadHash: preview.payload_hash,
      forceSkipTokenVerify: true
    });

    assert.equal(res.ok, true);
    assert.equal(res.unpersisted_fields.length, 0);
    assert.equal(res.warnings.some(w => w.code === 'EBAY_WRITE_NOT_PERSISTED'), false);

    // Fresh push and pull previews against read-back inventory report unchanged
    const freshPush = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory: res.inventory,
      liveOffer: res.offer,
      patch: {}
    });
    const freshPull = await buildPullPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory: res.inventory,
      liveOffer: res.offer
    });
    const pushCd = freshPush.fields.find(f => f.field === 'condition_description');
    const pullCd = freshPull.fields.find(f => f.field === 'condition_description');
    assert.ok(!pushCd || pushCd.changed === false);
    assert.ok(!pullCd || pullCd.changed === false);
  });

  test('simulated non-persistence produces loud EBAY_WRITE_NOT_PERSISTED warning and partial audit', async () => {
    const db = makeMockDb();
    const env = makeEnv(db);
    const item = makeItem();
    const liveInventory = makeLiveInventory({ condition: null, conditionDescription: '' });
    const liveOffer = makeLiveOffer();
    const proposedCondDesc = item.condition_notes;

    // Preview warns when live condition is missing (category 27286 case)
    const preview = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      patch: { condition_description: proposedCondDesc }
    });
    assert.equal(preview.warnings.some(w => w.code === 'CONDITION_DESCRIPTION_CONDITION_MISSING'), true);

    // Mock eBay returning 204 on PUT but keeping conditionDescription blank on GET read-back
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'PUT' && u.includes('/sell/inventory/v1/inventory_item/')) {
        return new Response(null, { status: 204 });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/inventory_item/')) {
        return new Response(JSON.stringify({
          ...liveInventory,
          conditionDescription: ''
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if ((!init.method || init.method === 'GET') && u.includes('/sell/inventory/v1/offer?sku=')) {
        return new Response(JSON.stringify({ offers: [liveOffer] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const res = await executePushWrite({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory,
      liveOffer,
      accessToken: 'test-token',
      ebayListingId: item.ebay_listing_id,
      ebayOfferId: item.ebay_offer_id,
      ebayInventorySku: item.ebay_inventory_sku,
      patch: { condition_description: proposedCondDesc },
      selectedFields: ['condition_description'],
      previewToken: preview.preview_token,
      payloadHash: preview.payload_hash,
      forceSkipTokenVerify: true
    });

    assert.equal(res.ok, true);
    assert.equal(res.unpersisted_fields.length, 1);
    assert.equal(res.unpersisted_fields[0].field, 'condition_description');
    assert.equal(res.unpersisted_fields[0].proposed, proposedCondDesc);
    assert.equal(res.unpersisted_fields[0].read_back, '');
    const warn = res.warnings.find(w => w.code === 'EBAY_WRITE_NOT_PERSISTED');
    assert.ok(warn);
    assert.equal(warn.field, 'condition_description');

    const outcomeRow = db.auditRows.find(r => r.bound.includes('outcome'));
    assert.ok(outcomeRow, 'outcome audit row should be recorded');
    assert.ok(outcomeRow.bound.includes('partial'), 'audit result must be partial on non-persistence');
    const errJson = outcomeRow.bound.find(v => typeof v === 'string' && v.includes('EBAY_WRITE_NOT_PERSISTED'));
    assert.ok(errJson, 'audit ebay_error_json must include EBAY_WRITE_NOT_PERSISTED');
  });

  test('buildPushPreview warns for NEW and NEW_OTHER conditions', async () => {
    const db = makeMockDb();
    const env = makeEnv(db);
    const item = makeItem();
    const liveOffer = makeLiveOffer();

    const previewNew = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory: makeLiveInventory({ condition: 'NEW' }),
      liveOffer,
      patch: { condition_description: item.condition_notes }
    });
    assert.equal(previewNew.warnings.some(w => w.code === 'CONDITION_DESCRIPTION_NEW_IGNORED'), true);

    const previewNewOther = await buildPushPreview({
      env,
      userId: item.user_id,
      actor: 'owner',
      item,
      liveInventory: makeLiveInventory({ condition: 'NEW_OTHER' }),
      liveOffer,
      patch: { condition_description: item.condition_notes }
    });
    assert.equal(previewNewOther.warnings.some(w => w.code === 'CONDITION_DESCRIPTION_UNSUPPORTED_BY_CONDITION'), true);
  });

  test('stripPlaceholderBrandFromDescription removes only placeholder Brand rows byte-for-byte', () => {
    assert.equal(isPlaceholderBrandValue(null), true);
    assert.equal(isPlaceholderBrandValue('Unbranded'), true);
    assert.equal(isPlaceholderBrandValue('Unknown'), true);
    assert.equal(isPlaceholderBrandValue('N/A'), true);
    assert.equal(isPlaceholderBrandValue('No Brand'), true);
    assert.equal(isPlaceholderBrandValue('Majestic'), false);

    const html = [
      '<ul>',
      '  <li><strong>Sport / Category:</strong> Hockey</li>',
      '  <li><strong>Brand:</strong> Unbranded</li>',
      '  <li><strong>Item Type:</strong> Puck</li>',
      '</ul>'
    ].join('\n');
    const htmlRes = stripPlaceholderBrandFromDescription(html, null);
    assert.equal(htmlRes.changed, true);
    assert.equal(htmlRes.removedCount, 1);
    assert.equal(htmlRes.cleaned, [
      '<ul>',
      '  <li><strong>Sport / Category:</strong> Hockey</li>',
      '  <li><strong>Item Type:</strong> Puck</li>',
      '</ul>'
    ].join('\n'));

    const plain = 'Sport: Hockey\nBrand: N/A\nBrand: Unknown\nBrand: No Brand\nTeam: Oilers\n';
    const plainRes = stripPlaceholderBrandFromDescription(plain, 'Unbranded');
    assert.equal(plainRes.changed, true);
    assert.equal(plainRes.removedCount, 3);
    assert.equal(plainRes.cleaned, 'Sport: Hockey\nTeam: Oilers\n');

    // Real brand item must be untouched even if HTML contains Brand: Unbranded
    const realRes = stripPlaceholderBrandFromDescription(html, 'Majestic');
    assert.equal(realRes.changed, false);
    assert.equal(realRes.cleaned, html);
  });

  test('Push preview and Reconcile classify stored placeholder Brand drift as push_available; real-brand item unaffected', async () => {
    const db = makeMockDb();
    const env = makeEnv(db);
    const placeholderItem = makeItem();
    const liveInventory = makeLiveInventory();
    const liveOffer = makeLiveOffer();

    const preview = await buildPushPreview({
      env,
      userId: placeholderItem.user_id,
      actor: 'owner',
      item: placeholderItem,
      liveInventory,
      liveOffer,
      patch: {}
    });
    const descField = preview.fields.find(f => f.field === 'description');
    assert.ok(descField);
    assert.equal(descField.changed, true);
    assert.equal(descField.default_selected, true);
    assert.equal(descField.proposed_value.includes('Brand:'), false);
    assert.equal(descField.proposed_value.includes('Sport / Category:'), true);
    assert.equal(descField.proposed_value.includes('Item Type:'), true);

    // Reconcile three-way compare against old baseline containing Brand: Unbranded
    const rawHtml = JSON.parse(placeholderItem.attributes).ebay_description;
    const oldBuilt = await buildSideSnapshot({
      title: 'Bill Ranford Signed Oilers Logo Hockey Puck',
      description: rawHtml,
      condition_description: '',
      aspects: { Sport: ['Hockey-NHL'], Team: ['Edmonton Oilers'] },
      category_id: '27286',
      condition: 'USED_EXCELLENT',
      current_list_price: 75,
      quantity: 1,
      image_urls: ['https://i.ebayimg.com/images/g/ABC123/s-l1600.jpg'],
      listing_status: 'Active',
      cert_number: null,
      authenticator: null
    });
    const snapshotRow = {
      item_id: placeholderItem.id,
      user_id: placeholderItem.user_id,
      ebay_listing_id: placeholderItem.ebay_listing_id,
      ebay_offer_id: placeholderItem.ebay_offer_id,
      ebay_inventory_sku: placeholderItem.ebay_inventory_sku,
      outpost_snapshot_json: JSON.stringify(oldBuilt.snapshot),
      ebay_snapshot_json: JSON.stringify(oldBuilt.snapshot),
      outpost_field_hashes_json: JSON.stringify(oldBuilt.hashes),
      ebay_field_hashes_json: JSON.stringify(oldBuilt.hashes)
    };
    const outpostState = buildOutpostComparableState(placeholderItem, JSON.parse(placeholderItem.attributes));
    const ebayState = {
      ...oldBuilt.snapshot,
      condition_description: '',
      ebay_listing_id: placeholderItem.ebay_listing_id,
      ebay_offer_id: placeholderItem.ebay_offer_id,
      ebay_inventory_sku: placeholderItem.ebay_inventory_sku
    };
    const cmp = await compareThreeWay(
      snapshotRow,
      placeholderItem,
      { ...outpostState, condition_description: '' },
      ebayState
    );
    assert.equal(cmp.outcome, 'push_available');
    assert.equal(cmp.field_summary.push_fields.includes('description'), true);

    // Read-only description_sync status flags placeholder_brand_drift
    const descSync = computeDescriptionSyncStatus(placeholderItem, oldBuilt.snapshot, null);
    assert.equal(descSync.status, 'differs');
    assert.equal(descSync.placeholder_brand_drift, true);

    // Real brand item with same HTML stays unchanged
    const realBrandAttrs = { ...JSON.parse(placeholderItem.attributes), brand: 'Majestic' };
    const realBrandItem = makeItem({ attributes: JSON.stringify(realBrandAttrs) });
    const realOutpostState = buildOutpostComparableState(realBrandItem, realBrandAttrs);
    const realCmp = await compareThreeWay(
      snapshotRow,
      realBrandItem,
      { ...realOutpostState, condition_description: '' },
      ebayState
    );
    assert.equal(realCmp.field_summary.push_fields.includes('description'), false);
    const realDescSync = computeDescriptionSyncStatus(realBrandItem, oldBuilt.snapshot, null);
    assert.equal(realDescSync.placeholder_brand_drift, false);
  });
});
