import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveItemPhotoInfo,
  computeListingCompleteness,
  getCompletenessGrade,
  getNonOverlappingSpecificsIssues
} from '../functions/utils/listingCompleteness.js';
import {
  parseBrowseSummaryItems,
  computePercentile,
  computeConfidence,
  computeFreshness,
  evaluatePricingGuidance,
  buildTerapeakSoldUrl,
  buildEbaySoldSearchUrl
} from '../functions/utils/pricingComps.js';
import {
  ATTENTION_RULES,
  evaluateAttentionRules
} from '../functions/utils/attentionEngine.js';
import {
  executeSingleItemCompRefresh,
  runBoundedCompRefreshBatch,
  onRequestCompletenessGet
} from '../functions/api/comps/pricing.js';
import { probeMarketplaceInsightsCapability } from '../functions/api/ebay/tokenHelper.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';
import { extractStaleCompsCount, runCompRefreshFlow } from '../src/utils/attentionHelpers.js';

function createD1Adapter(sqliteDb) {
  const wrapStmt = (sql, binds = []) => ({
    bind(...args) {
      return wrapStmt(sql, args);
    },
    async first() {
      const stmt = sqliteDb.prepare(sql);
      return stmt.get(...binds) ?? null;
    },
    async all() {
      const stmt = sqliteDb.prepare(sql);
      return { results: stmt.all(...binds) || [] };
    },
    async run() {
      const stmt = sqliteDb.prepare(sql);
      const info = stmt.run(...binds);
      return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
    },
    _exec() {
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('SELECT')) {
        return { results: sqliteDb.prepare(sql).all(...binds) || [] };
      }
      const info = sqliteDb.prepare(sql).run(...binds);
      return { success: true, meta: { changes: info.changes } };
    }
  });
  return {
    prepare: (sql) => wrapStmt(sql),
    async batch(stmts) {
      return stmts.map(s => s._exec());
    }
  };
}

function buildTestDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE auction_items (
      id TEXT PRIMARY KEY, user_id TEXT, item_name TEXT, sku TEXT, status TEXT,
      platform TEXT, category TEXT, athlete_person TEXT, authenticator TEXT, cert_number TEXT,
      cert_verified INTEGER DEFAULT 0, item_condition TEXT, current_list_price REAL,
      buyer_shipping_cost REAL DEFAULT 0, est_shipping_cost REAL DEFAULT 6.95,
      true_total_cost REAL DEFAULT 20, floor_price REAL, min_sell_price REAL,
      platform_fee_pct REAL DEFAULT 0.136, platform_flat_fee REAL DEFAULT 0.4,
      boost_pct REAL DEFAULT 0, reprice_locked INTEGER DEFAULT 0,
      storage_location TEXT, image_url TEXT, ebay_listing_id TEXT,
      bundle_parent_id TEXT, attributes TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE ebay_oauth_tokens (user_id TEXT PRIMARY KEY, ebay_username TEXT);
    CREATE TABLE ebay_sync_snapshots (
      id TEXT PRIMARY KEY, user_id TEXT, item_id TEXT, ebay_snapshot_json TEXT
    );
    CREATE TABLE market_comps (
      id TEXT PRIMARY KEY, item_id TEXT, user_id TEXT, source TEXT, comp_title TEXT,
      list_price REAL, shipping_fee REAL DEFAULT 0, landed_cost REAL, condition_id TEXT,
      condition_label TEXT, ebay_item_id TEXT, comp_url TEXT, observed_at TEXT,
      is_valid INTEGER DEFAULT 1, notes TEXT, snapshot_id TEXT, created_at TEXT
    );
    CREATE TABLE item_comp_snapshots (
      id TEXT PRIMARY KEY, user_id TEXT, item_id TEXT, source TEXT, status TEXT,
      query_text TEXT, category_id TEXT, filters_json TEXT, http_status INTEGER,
      error_code TEXT, error_message TEXT, upstream_total INTEGER DEFAULT 0,
      entries_count INTEGER DEFAULT 0, valid_count INTEGER DEFAULT 0,
      excluded_own_count INTEGER DEFAULT 0, shipping_unknown_count INTEGER DEFAULT 0,
      min_landed REAL, p25_landed REAL, median_landed REAL, p75_landed REAL, max_landed REAL,
      item_price_at_fetch REAL, item_floor_at_fetch REAL, subrequest_count INTEGER DEFAULT 0,
      actor TEXT, fetched_at TEXT, created_at TEXT
    );
    CREATE TABLE sync_audit (
      id TEXT PRIMARY KEY, operation_id TEXT, phase TEXT, user_id TEXT, item_id TEXT,
      sku_snapshot TEXT, title_snapshot TEXT, actor TEXT, operation TEXT, direction TEXT,
      route TEXT, ebay_listing_id TEXT, ebay_offer_id TEXT, ebay_inventory_sku TEXT,
      preview_token TEXT, idempotency_key TEXT, payload_hash TEXT,
      changes_json TEXT NOT NULL DEFAULT '[]', result TEXT NOT NULL,
      ebay_error_json TEXT, reversible INTEGER NOT NULL DEFAULT 0,
      irreversible_reason TEXT, undo_of TEXT, notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'jon@example.com')").run();
  raw.prepare("INSERT INTO ebay_oauth_tokens (user_id, ebay_username) VALUES ('u1', 'tt_globetrotter')").run();
  return { raw, db: createD1Adapter(raw) };
}

describe('Rec #4: Listing Completeness Rubric', () => {
  it('scores a complete signed memorabilia item 100 (Excellent)', () => {
    const item = {
      id: 'it1',
      status: 'Listed',
      item_condition: 'New',
      authenticator: 'JSA',
      cert_number: 'WB123456',
      cert_verified: 1,
      current_list_price: 120,
      floor_price: 80,
      est_shipping_cost: 6.95,
      storage_location: 'BIN-A1',
      attributes: JSON.stringify({
        ebay_title: 'Signed Ari Lehman Friday the 13th Mask Autographed Jason Voorhees JSA COA',
        ebay_description: '<p>' + 'Authentic hand-signed hockey mask with JSA COA. '.repeat(6) + '</p>',
        category_id: '261328',
        ebay_aspects_required: ['Player', 'Sport'],
        ebay_aspects: {
          Player: 'Ari Lehman',
          Sport: 'Horror',
          Autograph: 'Yes',
          Auth: 'JSA',
          Signed: 'Yes',
          Original: 'Original',
          Object: 'Mask',
          Country: 'US'
        },
        weight_oz: 24,
        pkg_length_in: 12,
        pkg_width_in: 10,
        pkg_height_in: 6
      })
    };
    const snap = {
      image_urls: {
        cover: 'https://i.ebayimg.com/1.jpg',
        ordered: Array.from({ length: 8 }, (_, i) => `https://i.ebayimg.com/${i + 1}.jpg`)
      }
    };
    const res = computeListingCompleteness(item, { snapshotJson: snap });
    assert.equal(res.score, 100);
    assert.equal(res.grade, 'Excellent');
    assert.equal(res.photo_source, 'ebay_snapshot');
    assert.equal(res.photo_count, 8);
    assert.equal(res.ops_checklist.storage_location_set, true);
    assert.deepEqual(getNonOverlappingSpecificsIssues(res), []);
  });

  it('gives unsigned items N/A full 10 points for authentication and respects grade boundaries', () => {
    assert.equal(getCompletenessGrade(90), 'Excellent');
    assert.equal(getCompletenessGrade(89), 'Good');
    assert.equal(getCompletenessGrade(75), 'Good');
    assert.equal(getCompletenessGrade(74), 'Needs Work');
    assert.equal(getCompletenessGrade(60), 'Needs Work');
    assert.equal(getCompletenessGrade(59), 'Poor');

    const res = computeListingCompleteness({
      authenticator: 'None',
      item_condition: 'New',
      current_list_price: 50,
      min_sell_price: 30,
      est_shipping_cost: 6.95,
      attributes: {}
    });
    const authCat = res.categories.find(c => c.key === 'authentication');
    assert.equal(authCat.earned, 10);
    assert.equal(authCat.not_applicable, true);
  });

  it('handles photo source priority including { cover, set, ordered } object shape', () => {
    const p1 = resolveItemPhotoInfo(
      { image_url: 'https://example.com/1.jpg', attributes: { image_urls: ['https://example.com/a.jpg'] } },
      { image_urls: { cover: 'c', set: ['1', '2', '3'], ordered: ['1', '2', '3', '4', '5'] } }
    );
    assert.equal(p1.photoSource, 'ebay_snapshot');
    assert.equal(p1.photoCount, 5);

    const p2 = resolveItemPhotoInfo(
      { image_url: 'https://example.com/1.jpg', attributes: { image_urls: ['a', 'b'] } },
      null
    );
    assert.equal(p2.photoSource, 'outpost_attributes');
    assert.equal(p2.photoCount, 2);

    const p3 = resolveItemPhotoInfo({ image_url: 'https://example.com/only.jpg' }, null);
    assert.equal(p3.photoSource, 'outpost_primary_only');
    assert.equal(p3.photoCount, 1);
  });

  it('Edge case #1: outpost_primary_only deducts score but NEVER flags photos_under_4 in Attention', () => {
    const item = {
      id: 'it-primary-only',
      status: 'Listed',
      item_condition: 'New',
      image_url: 'https://example.com/single.jpg',
      current_list_price: 80,
      floor_price: 40,
      attributes: JSON.stringify({
        ebay_title: 'Signed Jersey Test Title With Enough Characters For Full Score',
        ebay_description: 'x'.repeat(220),
        category_id: '261328',
        ebay_aspects_required: ['Sport'],
        ebay_aspects: { Sport: 'Football' }
      })
    };
    const comp = computeListingCompleteness(item);
    assert.equal(comp.photo_source, 'outpost_primary_only');
    assert.ok(comp.categories.find(c => c.key === 'photos').deductions.some(d => d.code === 'photos_under_4'));
    assert.equal(getNonOverlappingSpecificsIssues(comp).includes('photos_under_4'), false);

    // Multi-photo snapshot with only 2 photos SHOULD flag photos_under_4
    const compSnap2 = computeListingCompleteness(item, {
      snapshotJson: { image_urls: { ordered: ['u1', 'u2'] } }
    });
    assert.equal(compSnap2.photo_source, 'ebay_snapshot');
    assert.equal(getNonOverlappingSpecificsIssues(compSnap2).includes('photos_under_4'), true);
  });
});

describe('Rec #4: Browse Comp Parsing, Filtering, Stats & Floor-Safe Guidance', () => {
  it('excludes own_listing, for_parts (7000), invalid_price, excluded_keyword, low_relevance, and IQR outliers', () => {
    const raw = [
      { legacyItemId: '1', title: 'Ari Lehman Signed Mask JSA', price: { value: '100', currency: 'USD' }, seller: { username: 'tt_globetrotter' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '5' } }] },
      { legacyItemId: '2', title: 'Ari Lehman Signed Mask JSA', price: { value: '100', currency: 'USD' }, seller: { username: 'other' }, conditionId: '7000', shippingOptions: [{ shippingCost: { value: '5' } }] },
      { legacyItemId: '3', title: 'Ari Lehman Reprint Mask JSA', price: { value: '100', currency: 'USD' }, seller: { username: 'other' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '5' } }] },
      { legacyItemId: '4', title: 'Completely Unrelated Toaster', price: { value: '100', currency: 'USD' }, seller: { username: 'other' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '5' } }] },
      { legacyItemId: '5', title: 'Ari Lehman Signed Mask JSA', price: { value: '0', currency: 'USD' }, seller: { username: 'other' }, conditionId: '1000' },
      { legacyItemId: '6', title: 'Ari Lehman Signed Mask JSA', price: { value: '90', currency: 'USD' }, seller: { username: 's1' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '10' } }] },
      { legacyItemId: '7', title: 'Ari Lehman Signed Mask JSA', price: { value: '95', currency: 'USD' }, seller: { username: 's2' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '10' } }] },
      { legacyItemId: '8', title: 'Ari Lehman Signed Mask JSA', price: { value: '100', currency: 'USD' }, seller: { username: 's3' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '10' } }] },
      { legacyItemId: '9', title: 'Ari Lehman Signed Mask JSA', price: { value: '105', currency: 'USD' }, seller: { username: 's4' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '10' } }] },
      { legacyItemId: '10', title: 'Ari Lehman Signed Mask JSA', price: { value: '110', currency: 'USD' }, seller: { username: 's5' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '10' } }] },
      { legacyItemId: '11', title: 'Ari Lehman Signed Mask JSA', price: { value: '999', currency: 'USD' }, seller: { username: 's6' }, conditionId: '1000', shippingOptions: [{ shippingCost: { value: '0' } }] }
    ];
    const parsed = parseBrowseSummaryItems(raw, {
      query: 'Ari Lehman Signed Mask JSA',
      ownUsername: 'tt_globetrotter',
      ownListingId: '999999'
    });
    const byId = Object.fromEntries(parsed.entries.map(e => [e.ebay_item_id, e]));
    assert.equal(byId['1'].exclusion_reason, 'own_listing');
    assert.equal(byId['2'].exclusion_reason, 'for_parts');
    assert.equal(byId['3'].exclusion_reason, 'excluded_keyword');
    assert.equal(byId['4'].exclusion_reason, 'low_relevance');
    assert.equal(byId['5'].exclusion_reason, 'invalid_price');
    assert.equal(byId['11'].exclusion_reason, 'outlier');
    assert.equal(parsed.stats.valid_count, 5);
    assert.equal(parsed.stats.excluded_own_count, 1);
    assert.equal(parsed.stats.median_landed, 110);
    assert.equal(parsed.stats.shipping_unknown_count, 1);
  });

  it('computes percentiles, confidence, freshness, and floor-limited guidance accurately', () => {
    assert.equal(computePercentile([10, 20, 30, 40], 0.5), 25);
    assert.equal(computeConfidence(10), 'high');
    assert.equal(computeConfidence(5), 'medium');
    assert.equal(computeConfidence(2), 'low');
    assert.equal(computeConfidence(0), 'none');

    const nowMs = Date.parse('2026-12-22T18:00:00Z');
    assert.equal(computeFreshness('2026-12-20T18:00:00Z', nowMs), 'fresh');
    assert.equal(computeFreshness('2026-12-05T18:00:00Z', nowMs), 'aging');
    assert.equal(computeFreshness('2026-11-01T18:00:00Z', nowMs), 'stale');

    // Floor clamp: market median $60, floor $85 -> suggested $85, floor_limited: true
    const clamped = evaluatePricingGuidance({
      item: { id: 'i1', status: 'Listed', current_list_price: 120, floor_price: 85, true_total_cost: 50, est_shipping_cost: 6.95 },
      activeSnapshot: { id: 's1', status: 'success', valid_count: 8, median_landed: 60, p25_landed: 50, p75_landed: 70, fetched_at: '2026-12-20T18:00:00Z' },
      nowMs
    });
    assert.equal(clamped.position, 'above_market');
    assert.equal(clamped.suggested_price, 85);
    assert.equal(clamped.floor_limited, true);
    assert.ok(clamped.floor_limited_message.includes('below your floor'));

    // reprice_locked disables can_reprice
    const locked = evaluatePricingGuidance({
      item: { id: 'i2', status: 'Listed', current_list_price: 150, floor_price: 60, reprice_locked: 1 },
      activeSnapshot: { id: 's2', status: 'success', valid_count: 6, median_landed: 100, fetched_at: '2026-12-20T18:00:00Z' },
      nowMs
    });
    assert.equal(locked.reprice_locked, true);
    assert.equal(locked.can_reprice, false);

    // Sold benchmark (>= 3 within 90d) overrides active benchmark
    const soldPref = evaluatePricingGuidance({
      item: { id: 'i3', status: 'Listed', current_list_price: 100, floor_price: 50 },
      activeSnapshot: { id: 's3', status: 'success', valid_count: 10, median_landed: 200, fetched_at: '2026-12-20T18:00:00Z' },
      soldComps: [
        { source: 'ebay_sold', is_valid: 1, landed_cost: 90, observed_at: '2026-12-10T00:00:00Z' },
        { source: 'ebay_sold', is_valid: 1, landed_cost: 100, observed_at: '2026-12-12T00:00:00Z' },
        { source: 'ebay_sold', is_valid: 1, landed_cost: 110, observed_at: '2026-12-15T00:00:00Z' }
      ],
      nowMs
    });
    assert.equal(soldPref.benchmark_source, 'sold_logged');
    assert.equal(soldPref.benchmark, 100);
    assert.equal(soldPref.position, 'competitive');

    assert.ok(buildTerapeakSoldUrl('Ari Lehman').includes('www.ebay.com/sh/research'));
    assert.ok(buildEbaySoldSearchUrl('Ari Lehman').includes('LH_Sold=1'));
  });
});

describe('Rec #4: Attention Engine Rules (46 rules total after Rec #5, no-overlap)', () => {
  it('registers all 51 rules and fires price_above_market, price_below_market, comp_snapshot_stale, listing_specifics_incomplete with severity info', () => {
    assert.equal(Object.keys(ATTENTION_RULES).length, 51);
    const nowMs = Date.parse('2026-12-22T18:00:00Z');
    const items = [
      { id: 'above', sku: 'SKU-A', status: 'Listed', current_list_price: 150, floor_price: 60, item_condition: 'New', attributes: JSON.stringify({ ebay_description: 'short desc' }) },
      { id: 'below', sku: 'SKU-B', status: 'Listed', current_list_price: 70, floor_price: 60, item_condition: 'New', attributes: '{}' },
      { id: 'stale', sku: 'SKU-C', status: 'Listed', current_list_price: 50, floor_price: 20, item_condition: 'New', attributes: '{}' },
      { id: 'below_floor', sku: 'SKU-D', status: 'Listed', current_list_price: 40, floor_price: 60, item_condition: 'New', attributes: '{}' }
    ];
    const compSnapshots = [
      { id: 'cs1', item_id: 'above', status: 'success', valid_count: 8, median_landed: 100, fetched_at: '2026-12-20T18:00:00Z' },
      { id: 'cs2', item_id: 'below', status: 'success', valid_count: 8, median_landed: 100, fetched_at: '2026-12-20T18:00:00Z' },
      { id: 'cs3', item_id: 'below_floor', status: 'success', valid_count: 8, median_landed: 100, fetched_at: '2026-12-20T18:00:00Z' }
    ];
    const { findings } = evaluateAttentionRules({
      items,
      compSnapshots,
      compsTablesAvailable: true,
      mode: 'd1_only',
      nowMs
    });
    const above = findings.find(f => f.rule === 'price_above_market');
    const below = findings.filter(f => f.rule === 'price_below_market');
    const stale = findings.find(f => f.rule === 'comp_snapshot_stale');
    const spec = findings.find(f => f.rule === 'listing_specifics_incomplete');

    assert.equal(above?.severity, 'info');
    assert.equal(above?.item_id, 'above');
    assert.equal(below.length, 1);
    assert.equal(below[0].item_id, 'below'); // below_floor owned by price_below_floor
    assert.equal(stale?.severity, 'info');
    assert.equal(stale?.evidence.items[0].item_id, 'stale');
    assert.equal(spec?.severity, 'info');
    const aboveSpec = spec.evidence.items.find(r => r.item_id === 'above');
    assert.ok(aboveSpec.missing_codes.includes('description_short'));
    assert.equal(aboveSpec.missing_codes.includes('missing_ebay_title'), false); // Rec #2 owns
  });
});

describe('Rec #4: Worker Edge Cases (Ephemeral, Retention, Zero Fan-Out, Fail Loudly)', () => {
  it('Edge case #2: ephemeral item-less refresh writes 0 D1 rows and enforces subrequest ceiling', async () => {
    const { raw, db } = buildTestDb();
    const origFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({
        total: 1,
        itemSummaries: [{ legacyItemId: '111', title: 'Test Signed Ball', price: { value: '50', currency: 'USD' }, conditionId: '1000' }]
      }), { status: 200 });
    };
    try {
      const res = await executeSingleItemCompRefresh(
        { DB: db },
        'u1',
        { item: null, query: 'Test Signed Ball', preloadedAppToken: 'tok', maxSubrequests: 4 }
      );
      assert.equal(res.ok, true);
      assert.equal(res.ephemeral, true);
      assert.ok(res.subrequest_count <= 4);
      assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM item_comp_snapshots').get().c, 0);
      assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM market_comps').get().c, 0);
      assert.equal(urls.some(u => u.includes('www.ebay.com/sch')), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Edge case #4: retention pruning deletes ONLY pruned snapshot_id rows and preserves manual/Muse comps', async () => {
    const { raw, db } = buildTestDb();
    raw.prepare("INSERT INTO auction_items (id, user_id, item_name, status, current_list_price) VALUES ('it1', 'u1', 'Test Signed Ball', 'Listed', 100)").run();
    // Insert 1 manual/Muse sold comp (snapshot_id IS NULL)
    raw.prepare("INSERT INTO market_comps (id, item_id, user_id, source, list_price, landed_cost, is_valid, snapshot_id) VALUES ('mc-manual', 'it1', 'u1', 'ebay_sold', 95, 95, 1, NULL)").run();
    // Insert 5 older snapshots with linked browse comps
    for (let i = 1; i <= 5; i++) {
      const sid = `cs-old-${i}`;
      raw.prepare("INSERT INTO item_comp_snapshots (id, user_id, item_id, source, status, query_text, actor, fetched_at) VALUES (?, 'u1', 'it1', 'ebay_browse', 'success', 'Test', 'jon_ui', ?)").run(sid, `2026-12-0${i}T12:00:00Z`);
      raw.prepare("INSERT INTO market_comps (id, item_id, user_id, source, list_price, landed_cost, is_valid, snapshot_id) VALUES (?, 'it1', 'u1', 'ebay_browse', 100, 100, 1, ?)").run(`mc-old-${i}`, sid);
    }
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      total: 1,
      itemSummaries: [{ legacyItemId: '500', title: 'Test Signed Ball', price: { value: '105', currency: 'USD' }, conditionId: '1000' }]
    }), { status: 200 });
    try {
      const item = raw.prepare("SELECT * FROM auction_items WHERE id = 'it1'").get();
      const res = await executeSingleItemCompRefresh(
        { DB: db },
        'u1',
        { item, query: 'Test Signed Ball', force: true, preloadedAppToken: 'tok' }
      );
      assert.equal(res.ok, true);
      assert.equal(res.pruned_snapshot_count, 1);
      assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM item_comp_snapshots').get().c, 5);
      // Oldest snapshot cs-old-1 and its market_comps row are gone
      assert.equal(raw.prepare("SELECT COUNT(*) AS c FROM market_comps WHERE snapshot_id = 'cs-old-1'").get().c, 0);
      // Manual/Muse comp with snapshot_id IS NULL MUST survive
      assert.equal(raw.prepare("SELECT COUNT(*) AS c FROM market_comps WHERE id = 'mc-manual'").get().c, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Edge case #3: GET /api/items/completeness returns strictly 1 row per item even with multiple snapshots', async () => {
    const { raw, db } = buildTestDb();
    raw.prepare("INSERT INTO auction_items (id, user_id, item_name, status, current_list_price) VALUES ('it1', 'u1', 'Item 1', 'Listed', 100)").run();
    raw.prepare("INSERT INTO item_comp_snapshots (id, user_id, item_id, source, status, query_text, actor, fetched_at) VALUES ('s1', 'u1', 'it1', 'ebay_browse', 'success', 'q', 'jon_ui', '2026-12-01T00:00:00Z')").run();
    raw.prepare("INSERT INTO item_comp_snapshots (id, user_id, item_id, source, status, query_text, actor, fetched_at) VALUES ('s2', 'u1', 'it1', 'ebay_browse', 'success', 'q', 'jon_ui', '2026-12-10T00:00:00Z')").run();
    raw.prepare("INSERT INTO ebay_sync_snapshots (id, user_id, item_id, ebay_snapshot_json) VALUES ('es1', 'u1', 'it1', '{}')").run();
    raw.prepare("INSERT INTO ebay_sync_snapshots (id, user_id, item_id, ebay_snapshot_json) VALUES ('es2', 'u1', 'it1', '{}')").run();

    const req = new Request('https://techtrekgt.com/outpost/api/items/completeness?status=Listed');
    setMuseAuthPayload(req, { userId: 'u1', email: 'jon@example.com' });
    const resp = await onRequestCompletenessGet({ request: req, env: { DB: db } });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.items.length, 1);
    assert.equal(body.summary.total, 1);
    assert.equal(body.subrequest_count, 0);
  });

  it('fails loudly when Marketplace Insights token/scope returns 403 and never scrapes eBay HTML', async () => {
    const origFetch = globalThis.fetch;
    const calledUrls = [];
    globalThis.fetch = async (url) => {
      calledUrls.push(String(url));
      return new Response(JSON.stringify({ error: 'invalid_scope', error_description: 'The requested scope is invalid' }), { status: 400 });
    };
    try {
      const probe = await probeMarketplaceInsightsCapability({
        EBAY_CLIENT_ID: 'fake-id',
        EBAY_CLIENT_SECRET: 'fake-secret'
      });
      assert.equal(probe.capability, 'unavailable');
      assert.equal(probe.http_status, 400);
      assert.equal(probe.error_code, 'invalid_scope');
      assert.equal(probe.subrequests, 1);
      assert.equal(calledUrls.some(u => u.includes('www.ebay.com/sch')), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('contains zero em dashes or en dashes in all Rec #4 new files', () => {
    const files = [
      'functions/utils/listingCompleteness.js',
      'functions/utils/pricingComps.js',
      'functions/api/comps/pricing.js',
      'migrations/0026_item_comp_snapshots.sql',
      'src/components/comps/ReviewPriceChangeModal.jsx',
      'src/components/comps/MarketPositionCard.jsx',
      'src/components/comps/CompletenessBreakdownCard.jsx'
    ];
    const root = path.resolve(process.cwd());
    for (const rel of files) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(/[\u2013\u2014]/.test(text), false, `Found em/en dash in ${rel}`);
    }
  });
});

describe('AttentionView: Refresh market comps handler & cooldown guard', () => {
  it('runs d1_only attention detection and reloads queue on success (29 -> 19)', async () => {
    const calls = [];
    const refreshingStates = [];
    let lastBanner = null;
    let lastError = 'stale';
    const feedbacks = [];

    const outcome = await runCompRefreshFlow({
      refreshBatchComps: async (payload) => {
        calls.push(['refreshBatchComps', payload]);
        return { ok: true, refreshed: 10, cached: 0, failed: 0, skipped_budget: [], subrequest_count: 10 };
      },
      runAttentionDetection: async (payload) => {
        calls.push(['runAttentionDetection', payload]);
        return { success: true };
      },
      loadQueue: async () => {
        calls.push(['loadQueue']);
        return {
          items: [{
            rule: 'comp_snapshot_stale',
            status: 'open',
            evidence: { grouped: true, items: Array.from({ length: 19 }, (_, i) => ({ item_id: `it-${i}` })) }
          }]
        };
      },
      setRefreshing: (v) => refreshingStates.push(v),
      setBanner: (v) => { lastBanner = v; },
      setError: (v) => { lastError = v; },
      setFeedback: (v) => feedbacks.push(v)
    });

    assert.deepEqual(calls, [
      ['refreshBatchComps', { mode: 'stalest' }],
      ['runAttentionDetection', { mode: 'd1_only' }],
      ['loadQueue']
    ]);
    assert.deepEqual(refreshingStates, [true, false]);
    assert.equal(lastError, '');
    assert.equal(feedbacks[0].type, 'progress');
    assert.equal(outcome.ok, true);
    assert.equal(outcome.type, 'success');
    assert.equal(outcome.remainingCount, 19);
    assert.match(lastBanner.message, /Refreshed 10 item\(s\)/);
    assert.match(lastBanner.message, /19 stale item\(s\) remaining/);
  });

  it('reports all stale pricing comps cleared when tile auto-resolves', async () => {
    let lastBanner = null;
    const outcome = await runCompRefreshFlow({
      refreshBatchComps: async () => ({ ok: true, refreshed: 3, cached: 0, failed: 0, skipped_budget: [], subrequest_count: 3 }),
      runAttentionDetection: async () => ({ success: true }),
      loadQueue: async () => ({ items: [] }),
      setRefreshing: () => {},
      setBanner: (v) => { lastBanner = v; },
      setError: () => {},
      setFeedback: () => {}
    });
    assert.equal(outcome.type, 'success');
    assert.equal(outcome.remainingCount, 0);
    assert.match(lastBanner.message, /All stale pricing comps cleared/);
    assert.equal(extractStaleCompsCount([{ rule: 'comp_snapshot_stale', status: 'resolved', evidence: { items: [{ item_id: 'a' }] } }]), 0);
  });

  it('surfaces warning banner on partial failure, cached items, and skipped_budget', async () => {
    let lastBanner = null;
    let lastFeedback = null;
    const outcome = await runCompRefreshFlow({
      refreshBatchComps: async () => ({
        ok: true,
        refreshed: 4,
        cached: 2,
        failed: 2,
        skipped_budget: ['it-9', 'it-10'],
        subrequest_count: 25
      }),
      runAttentionDetection: async () => ({ success: true }),
      loadQueue: async () => ({
        items: [{
          rule: 'comp_snapshot_stale',
          status: 'open',
          evidence: { grouped: true, items: Array.from({ length: 23 }, (_, i) => ({ item_id: `it-${i}` })) }
        }]
      }),
      setRefreshing: () => {},
      setBanner: (v) => { lastBanner = v; },
      setError: () => {},
      setFeedback: (v) => { lastFeedback = v; }
    });
    assert.equal(outcome.type, 'warning');
    assert.equal(lastBanner.type, 'warning');
    assert.equal(lastFeedback.type, 'warning');
    assert.match(lastBanner.message, /Refreshed 4 item\(s\), 2 already cached, 2 failed, 2 skipped \(subrequest budget\)/);
    assert.match(lastBanner.message, /23 stale item\(s\) remaining/);
  });

  it('surfaces error and skips attention re-run when all items fail or request throws', async () => {
    let attentionCalls = 0;
    let lastError = '';
    const refreshingStates = [];
    const allFail = await runCompRefreshFlow({
      refreshBatchComps: async () => ({
        ok: true,
        refreshed: 0,
        cached: 0,
        failed: 5,
        skipped_budget: [],
        results: [{ ok: false, error: 'Browse API HTTP 503' }],
        subrequest_count: 5
      }),
      runAttentionDetection: async () => { attentionCalls += 1; },
      loadQueue: async () => ({ items: [] }),
      setRefreshing: (v) => refreshingStates.push(v),
      setBanner: () => {},
      setError: (v) => { lastError = v; },
      setFeedback: () => {}
    });
    assert.equal(allFail.ok, false);
    assert.equal(allFail.type, 'error');
    assert.equal(attentionCalls, 0);
    assert.deepEqual(refreshingStates, [true, false]);
    assert.match(lastError, /Comp refresh failed for all 5 item\(s\)/);
    assert.match(lastError, /Browse API HTTP 503/);

    let cooldownErr = '';
    const cooldownRes = await runCompRefreshFlow({
      refreshBatchComps: async () => { throw new Error('Batch comp refresh is on a 5-minute cooldown.'); },
      runAttentionDetection: async () => { attentionCalls += 1; },
      loadQueue: async () => ({ items: [] }),
      setRefreshing: () => {},
      setBanner: () => {},
      setError: (v) => { cooldownErr = v; },
      setFeedback: () => {}
    });
    assert.equal(cooldownRes.ok, false);
    assert.equal(cooldownRes.type, 'error');
    assert.equal(attentionCalls, 0);
    assert.match(cooldownErr, /5-minute cooldown/);
  });

  it('warns if d1_only attention re-run fails after comps refresh succeeded', async () => {
    let lastBanner = null;
    const outcome = await runCompRefreshFlow({
      refreshBatchComps: async () => ({ ok: true, refreshed: 2, cached: 0, failed: 0, skipped_budget: [], subrequest_count: 2 }),
      runAttentionDetection: async () => { throw new Error('D1 timeout'); },
      loadQueue: async () => ({ items: [] }),
      setRefreshing: () => {},
      setBanner: (v) => { lastBanner = v; },
      setError: () => {},
      setFeedback: () => {}
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.type, 'warning');
    assert.match(lastBanner.message, /Queue refresh failed: D1 timeout/);
  });

  it('does not trigger 5-minute batch cooldown when token fetch fails or zero items refresh', async () => {
    const { raw, db } = buildTestDb();
    raw.prepare("INSERT INTO users (id, email) VALUES ('u-cool-fail', 'f@example.com')").run();
    raw.prepare("INSERT INTO auction_items (id, user_id, item_name, status, current_list_price) VALUES ('it-cf-1', 'u-cool-fail', 'Signed Ball', 'Listed', 50)").run();

    const origFetch = globalThis.fetch;
    try {
      // Missing credentials -> token fetch fails
      const fail1 = await runBoundedCompRefreshBatch({ DB: db }, 'u-cool-fail', { mode: 'stalest' });
      assert.equal(fail1.ok, false);
      assert.notEqual(fail1.cooldown_active, true);

      // Immediate retry must NOT hit 429 cooldown
      const fail2 = await runBoundedCompRefreshBatch({ DB: db }, 'u-cool-fail', { mode: 'stalest' });
      assert.equal(fail2.ok, false);
      assert.notEqual(fail2.httpStatus, 429);

      // All-items-failed Browse response must also NOT trigger cooldown
      globalThis.fetch = async (url) => {
        if (String(url).includes('/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'tok-fail-test', expires_in: 7200 }), { status: 200 });
        }
        return new Response(JSON.stringify({ errors: [{ errorId: 500, message: 'Upstream failure' }] }), { status: 503 });
      };
      const env = { DB: db, EBAY_CLIENT_ID: 'cid-fail', EBAY_CLIENT_SECRET: 'sec-fail' };
      const batchFail1 = await runBoundedCompRefreshBatch(env, 'u-cool-fail', { mode: 'stalest' });
      assert.equal(batchFail1.ok, true);
      assert.equal(batchFail1.success, true);
      assert.equal(batchFail1.refreshed, 0);
      assert.equal(batchFail1.failed, 1);

      const batchFail2 = await runBoundedCompRefreshBatch(env, 'u-cool-fail', { mode: 'stalest' });
      assert.equal(batchFail2.ok, true);
      assert.notEqual(batchFail2.cooldown_active, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('AttentionView.jsx wires runCompRefreshFlow with inline feedback, no alert(), and zero em/en dashes', () => {
    const root = path.resolve(process.cwd());
    const viewText = fs.readFileSync(path.join(root, 'src/components/AttentionView.jsx'), 'utf8');
    const helpersText = fs.readFileSync(path.join(root, 'src/utils/attentionHelpers.js'), 'utf8');
    assert.equal(/\balert\(/.test(viewText), false);
    assert.match(viewText, /runCompRefreshFlow/);
    assert.match(viewText, /Refreshing comps\.\.\./);
    assert.match(viewText, /compRefreshFeedback/);
    assert.equal(/[\u2013\u2014]/.test(viewText), false);
    assert.equal(/[\u2013\u2014]/.test(helpersText), false);
  });
});
