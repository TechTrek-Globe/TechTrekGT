import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DatabaseSync } from 'node:sqlite';
import { createServer as createViteServer } from 'vite';

import {
  LISTING_COMPLETENESS_LABEL,
  computeListingCompleteness,
  deriveReadinessFromCompleteness,
  getAttentionHealthAlerts,
  getCompletenessExcludedFields
} from '../functions/utils/listingCompleteness.js';
import { computeListingReadiness } from '../src/utils/listingReadiness.js';
import { evaluateAttentionRules, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import { computeDaysOnMarket, computeAgingDecaySuggestion } from '../functions/utils/auction.js';
import { getListedCountsBreakdown } from '../functions/api/ebay/reconcile-inventory.js';
import { onRequestGet as dashboardGet } from '../functions/api/dashboard.js';
import { onRequestGet as attentionGet } from '../functions/api/attention.js';
import { onRequestGet as taxReportGet } from '../functions/api/reports/tax.js';
import { onRequestGet as nonVinePnlGet } from '../functions/api/reports/non-vine-pnl.js';
import { onRequestGet as itemGet } from '../functions/api/items/[id].js';
import { onRequestGet as itemsEnrichedGet } from '../functions/api/items/enriched.js';
import { onRequestGet as itemsListGet } from '../functions/api/items/index.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

const MCGRIFF_ID = 'item-mcgriff-0000-4000-8000-000000000001';
const MCGRIFF_FIXTURE = {
  id: MCGRIFF_ID,
  user_id: 'u-4a',
  sku: 'OP-260727-PBHM',
  item_name: 'Fred McGriff Signed Baseball Bat',
  status: 'Listed',
  listing_status: 'Active',
  platform: 'eBay',
  category: 'Bat',
  authenticator: 'JSA',
  cert_number: 'ZZ999001',
  cert_verified: 1,
  item_condition: 'Used',
  ebay_listing_id: '336898745307',
  ebay_offer_id: 'off-mcgriff',
  ebay_inventory_sku: 'OP-260727-PBHM',
  date_listed: '2026-11-15',
  date_acquired: '2026-07-27',
  days_on_market: 0,
  unit_price: 55,
  true_total_cost: 62.5,
  current_list_price: 179.99,
  floor_price: 110,
  min_sell_price: 110,
  est_shipping_cost: 14.5,
  storage_location: '',
  image_url: 'https://example.com/mcgriff-1.jpg',
  attributes: JSON.stringify({
    ebay_title: 'Fred McGriff Signed Baseball Bat Hall of Fame JSA Certified Auto',
    ebay_description: 'Authenticated Fred McGriff autographed baseball bat with JSA hologram. '.repeat(4),
    category_id: '27260',
    ebay_aspects: {
      Sport: 'Baseball',
      Player: 'Fred McGriff',
      Team: 'Atlanta Braves',
      'Autograph Authentication': 'JSA',
      Signed: 'Yes',
      Original: 'Original',
      Product: 'Bat',
      League: 'MLB'
    },
    ebay_aspects_required: ['Sport', 'Player'],
    image_urls: Array.from({ length: 8 }, (_, i) => `https://example.com/mcgriff-${i + 1}.jpg`)
  })
};

function createD1Adapter(sqliteDb) {
  const wrapStmt = (sql, binds = []) => ({
    bind(...args) {
      return wrapStmt(sql, args);
    },
    async first() {
      return sqliteDb.prepare(sql).get(...binds) ?? null;
    },
    async all() {
      return { results: sqliteDb.prepare(sql).all(...binds) || [] };
    },
    async run() {
      const info = sqliteDb.prepare(sql).run(...binds);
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

function makeAuthedRequest(url) {
  const req = new Request(url, { method: 'GET' });
  setMuseAuthPayload(req, { userId: 'u-4a' });
  return req;
}

function buildTranche4aDb() {
  const raw = new DatabaseSync(':memory:');
  const schemaSql = fs.readFileSync(path.resolve('auction-schema.sql'), 'utf8');
  raw.exec(schemaSql);
  raw.prepare('INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)').run('u-4a', 'owner@example.com', 'Owner', 'hash');
  raw.prepare('INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES (?, ?, ?)').run('inv-4a', 'u-4a', 'INV-4A-001');

  // Seed McGriff bat + 28 other listed items with eBay IDs (total 29 with IDs)
  const insertItem = raw.prepare(`
    INSERT INTO auction_items (
      id, user_id, invoice_id, sku, item_name, status, listing_status, platform, category,
      authenticator, cert_number, cert_verified, item_condition,
      ebay_listing_id, ebay_offer_id, ebay_inventory_sku, bundle_parent_id,
      date_listed, date_acquired, days_on_market, unit_price, true_total_cost,
      current_list_price, floor_price, min_sell_price, est_shipping_cost,
      storage_location, image_url, attributes
    ) VALUES (?, ?, 'inv-4a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertItem.run(
    MCGRIFF_FIXTURE.id, MCGRIFF_FIXTURE.user_id, MCGRIFF_FIXTURE.sku, MCGRIFF_FIXTURE.item_name,
    MCGRIFF_FIXTURE.status, MCGRIFF_FIXTURE.listing_status, MCGRIFF_FIXTURE.platform, MCGRIFF_FIXTURE.category,
    MCGRIFF_FIXTURE.authenticator, MCGRIFF_FIXTURE.cert_number, MCGRIFF_FIXTURE.cert_verified, MCGRIFF_FIXTURE.item_condition,
    MCGRIFF_FIXTURE.ebay_listing_id, MCGRIFF_FIXTURE.ebay_offer_id, MCGRIFF_FIXTURE.ebay_inventory_sku, null,
    MCGRIFF_FIXTURE.date_listed, MCGRIFF_FIXTURE.date_acquired, MCGRIFF_FIXTURE.days_on_market, MCGRIFF_FIXTURE.unit_price, MCGRIFF_FIXTURE.true_total_cost,
    MCGRIFF_FIXTURE.current_list_price, MCGRIFF_FIXTURE.floor_price, MCGRIFF_FIXTURE.min_sell_price, MCGRIFF_FIXTURE.est_shipping_cost,
    MCGRIFF_FIXTURE.storage_location, MCGRIFF_FIXTURE.image_url, MCGRIFF_FIXTURE.attributes
  );

  for (let i = 2; i <= 29; i += 1) {
    const id = `item-listed-${String(i).padStart(2, '0')}`;
    const sku = `OP-261101-T${String(i).padStart(3, '0')}`;
    insertItem.run(
      id, 'u-4a', sku, `Test Listed Item ${i}`,
      'Listed', 'Active', 'eBay', 'Jersey',
      '', '', 0, 'Used',
      `3369000000${String(i).padStart(2, '0')}`, `off-${i}`, sku, null,
      '2026-12-10', '2026-11-01', 0, 25, 30,
      75, 45, 45, 8.95,
      'Bin A1', 'https://example.com/item.jpg', '{}'
    );
  }

  // 30th Listed item: bundle child OP-261107-S3G9 without eBay ID
  insertItem.run(
    'item-rosas-s3g9', 'u-4a', 'OP-261107-S3G9', 'Raul Rosas Jr. Signed Glove',
    'Listed', 'Active', 'eBay', 'Glove',
    'JSA', '', 0, 'Used',
    null, null, null, MCGRIFF_ID,
    '2026-11-15', '2026-11-07', 0, 20, 25,
    0, 35, 35, 8.95,
    '', '', '{}'
  );

  return { raw, db: createD1Adapter(raw) };
}

describe('Tranche 4A: Overlap and Correctness Sweep (4a, 4e, 4f)', () => {
  it('(4a) single shared rule list drives completeness, readiness, and attention with explicit exclusions', () => {
    // Shipping tracking ON: blank weight/dims/storage deducts below 100%
    const compOn = computeListingCompleteness(MCGRIFF_FIXTURE, {
      trackShippingPackage: true,
      trackStorageLocation: true,
      nowIso: '2026-12-28T12:00:00Z'
    });
    assert.equal(compOn.score_label, LISTING_COMPLETENESS_LABEL);
    assert.equal(compOn.score, 92); // -4 weight, -4 dims (outbound est $14.50 passes)
    assert.match(compOn.excluded_note, /storage location/i);
    assert.deepEqual(compOn.excluded_fields, ['storage location']);

    // Shipping tracking OFF: re-normalized over 90 points can reach 100, MUST state exclusions plainly
    const compOff = computeListingCompleteness(MCGRIFF_FIXTURE, {
      trackShippingPackage: false,
      trackStorageLocation: true,
      nowIso: '2026-12-28T12:00:00Z'
    });
    assert.equal(compOff.score_label, 'Listing completeness');
    assert.equal(compOff.score, 100);
    assert.match(compOff.excluded_note, /shipping\/package/i);
    assert.match(compOff.excluded_note, /storage location/i);
    const excl = getCompletenessExcludedFields({ trackShippingPackage: false, trackStorageLocation: false });
    assert.equal(excl.excluded_fields.length, 2);

    // Readiness derives strictly from completeness.health_checks (never contradicts)
    const readinessFromComp = deriveReadinessFromCompleteness(compOn);
    const readinessDirect = computeListingReadiness(MCGRIFF_FIXTURE, {
      trackShippingPackage: true,
      trackStorageLocation: true,
      nowIso: '2026-12-28T12:00:00Z'
    });
    assert.deepEqual(readinessDirect, readinessFromComp);

    // Attention alerts derive from the exact same completeness evaluation
    const alertsOn = getAttentionHealthAlerts(compOn, { trackShippingPackage: true, trackStorageLocation: true });
    assert.equal(alertsOn.missing_package_weight_dims, true);
    assert.equal(alertsOn.missing_storage_location, true);
    assert.equal(alertsOn.missing_cert_on_signed, false);
    assert.equal(alertsOn.missing_ebay_title, false);

    const alertsOff = getAttentionHealthAlerts(compOff, { trackShippingPackage: false, trackStorageLocation: false });
    assert.equal(alertsOff.missing_package_weight_dims, false);
    assert.equal(alertsOff.missing_storage_location, false);

    const evalRes = evaluateAttentionRules({
      items: [MCGRIFF_FIXTURE],
      syncSettings: { track_shipping_package: 1, track_storage_location: 1 },
      mode: 'd1_only',
      nowMs: Date.parse('2026-12-28T12:00:00Z')
    });
    const pkgFinding = evalRes.findings.find(f => f.rule === ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS);
    const storageFinding = evalRes.findings.find(f => f.rule === ATTENTION_RULES.MISSING_STORAGE_LOCATION);
    assert.ok(pkgFinding);
    assert.ok(storageFinding);
    assert.equal(pkgFinding.evidence.items[0].sku, 'OP-260727-PBHM');
    assert.equal(storageFinding.evidence.items[0].sku, 'OP-260727-PBHM');
  });

  it('(4e) Dashboard, Reports, and Attention endpoints return identical listed_counts (30 / 29 / 1, bundle child named)', async () => {
    const { db } = buildTranche4aDb();
    const env = { DB: db };

    const canonical = await getListedCountsBreakdown(db, 'u-4a');
    assert.equal(canonical.listed_total, 30);
    assert.equal(canonical.listed_with_ebay_id, 29);
    assert.equal(canonical.listed_without_ebay_id, 1);
    assert.equal(canonical.excluded_items[0].sku, 'OP-261107-S3G9');
    assert.equal(canonical.excluded_items[0].bundle_parent_id, MCGRIFF_ID);

    const dashRes = await dashboardGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/dashboard'), env });
    assert.equal(dashRes.status, 200);
    const dash = await dashRes.json();
    assert.deepEqual(dash.listed_counts, canonical);
    assert.equal(dash.inventory.listed_items, 30);
    assert.equal(dash.channels_summary.ebay_active, 29);

    const attRes = await attentionGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/attention'), env });
    assert.equal(attRes.status, 200);
    const att = await attRes.json();
    assert.deepEqual(att.listed_counts, canonical);

    const taxRes = await taxReportGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/reports/tax?year=2026'), env });
    assert.equal(taxRes.status, 200);
    const tax = await taxRes.json();
    assert.deepEqual(tax.listed_counts, canonical);

    const pnlRes = await nonVinePnlGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/reports/non-vine-pnl?range=all'), env });
    assert.equal(pnlRes.status, 200);
    const pnl = await pnlRes.json();
    assert.deepEqual(pnl.listed_counts, canonical);
  });

  it('(4f) Fred McGriff OP-260727-PBHM days_on_market computes from date_listed (43 days on 2026-12-28, never 0)', async () => {
    assert.equal(computeDaysOnMarket(MCGRIFF_FIXTURE, '2026-12-28'), 43);
    assert.equal(computeDaysOnMarket({ ...MCGRIFF_FIXTURE, date_listed: '2026-11-15T18:30:00Z' }, '2026-12-28'), 43);
    assert.equal(computeAgingDecaySuggestion(MCGRIFF_FIXTURE, {}, { referenceDate: '2026-12-28' }).days_listed, 43);
    assert.equal(computeAgingDecaySuggestion(MCGRIFF_FIXTURE, {}, { referenceDate: '2026-12-28' }).tier, '31-60d');

    const { db } = buildTranche4aDb();
    const env = { DB: db };
    const expectedToday = computeDaysOnMarket(MCGRIFF_FIXTURE);
    assert.ok(expectedToday >= 43, `Expected >= 43 elapsed days from 2026-11-15, got ${expectedToday}`);

    const getRes = await itemGet({ request: makeAuthedRequest(`https://techtrekgt.com/outpost/api/items/${MCGRIFF_ID}`), env });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.item.days_on_market, expectedToday);
    assert.notEqual(getJson.item.days_on_market, 0);

    const enrichedRes = await itemsEnrichedGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/items/enriched?status=Listed&limit=50'), env });
    assert.equal(enrichedRes.status, 200);
    const enrichedJson = await enrichedRes.json();
    const mcgriffEnriched = enrichedJson.items.find(it => it.sku === 'OP-260727-PBHM');
    assert.ok(mcgriffEnriched);
    assert.equal(mcgriffEnriched.days_on_market, expectedToday);

    const listRes = await itemsListGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/items?status=Listed&limit=50'), env });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    const mcgriffList = listJson.items.find(it => it.sku === 'OP-260727-PBHM');
    assert.ok(mcgriffList);
    assert.equal(mcgriffList.days_on_market, expectedToday);

    const dashRes = await dashboardGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/dashboard'), env });
    const dashJson = await dashRes.json();
    const mcgriffStagnant = dashJson.stagnant_listings.find(it => it.sku === 'OP-260727-PBHM');
    assert.ok(mcgriffStagnant);
    assert.equal(mcgriffStagnant.days_on_market, expectedToday);
    assert.equal(mcgriffStagnant.days_listed, expectedToday);
  });

  it('SSR renders Listing completeness scope note and ListedCountsBadge parity strip', async () => {
    const vite = await createViteServer({
      root: path.resolve('.'),
      logLevel: 'silent',
      server: { middlewareMode: true },
      ssr: { external: ['react', 'react-dom', 'lucide-react'] }
    });
    try {
      const { CompletenessBreakdownCard } = await vite.ssrLoadModule('/src/components/comps/CompletenessBreakdownCard.jsx');
      const { ListedCountsBadge } = await vite.ssrLoadModule('/src/components/ui/ListedCountsBadge.jsx');

      const compOff = computeListingCompleteness(MCGRIFF_FIXTURE, {
        trackShippingPackage: false,
        trackStorageLocation: true,
        nowIso: '2026-12-28T12:00:00Z'
      });
      const compHtml = renderToStaticMarkup(React.createElement(CompletenessBreakdownCard, { completeness: compOff }));
      assert.match(compHtml, /Listing completeness/);
      assert.match(compHtml, /100\/100/);
      assert.match(compHtml, /Excludes shipping\/package fields \(weight, dimensions, outbound estimate\) and storage location/);

      const badgeHtml = renderToStaticMarkup(React.createElement(ListedCountsBadge, {
        listedCounts: {
          listed_total: 30,
          listed_with_ebay_id: 29,
          listed_without_ebay_id: 1,
          excluded_items: [{ sku: 'OP-261107-S3G9', bundle_parent_id: MCGRIFF_ID }]
        },
        testId: 'parity-badge'
      }));
      assert.match(badgeHtml, /Listed:/);
      assert.match(badgeHtml, />30</);
      assert.match(badgeHtml, />29</);
      assert.match(badgeHtml, />1</);
      assert.match(badgeHtml, /OP-261107-S3G9 \(bundle child\)/);
    } finally {
      await vite.close();
    }
  });

  it('Hygiene: zero em dashes or en dashes in Tranche 4A files', () => {
    const files = [
      'functions/utils/auction.js',
      'functions/utils/listingCompleteness.js',
      'functions/utils/attentionEngine.js',
      'functions/api/attention.js',
      'functions/api/dashboard.js',
      'functions/api/reports/tax.js',
      'functions/api/reports/non-vine-pnl.js',
      'functions/api/items/enriched.js',
      'functions/api/items/index.js',
      'functions/api/items/[id].js',
      'functions/api/comps/pricing.js',
      'src/utils/listingReadiness.js',
      'src/components/ui/ListedCountsBadge.jsx',
      'src/components/comps/CompletenessBreakdownCard.jsx',
      'src/components/edit/EditModalSummaryBar.jsx',
      'src/components/edit/EditTabNav.jsx',
      'src/components/inventory/InventoryGridRow.jsx',
      'src/components/inventory/PricingCard.jsx',
      'src/components/DashboardView.jsx',
      'src/components/AttentionView.jsx',
      'src/components/TaxReportModal.jsx',
      'tests/tranche4a-overlap-correctness.test.js'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.equal(/[\u2013\u2014]/.test(text), false, `Found em/en dash in ${rel}`);
    }
  });
});
