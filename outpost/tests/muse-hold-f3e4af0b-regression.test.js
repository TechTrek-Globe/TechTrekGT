/**
 * Regression tests for MUSE Step 4 HOLD findings on techtrek-outpost @ f3e4af0b.
 * Uses the captured live OP-260727-PBHM fixture shape:
 *   id: item-e0552ddd-c68f-48e9-b61a-617cac4e31d8
 *   eBay: 336898745307, date_listed: 2026-11-15
 *   duplicate Brand / Brand: ("Louisville Slugger")
 *   identical condition_notes & condition_subheader
 *   live snapshot median $235.98, range $200.00 - $269.99, suggested $222.99
 *   vs stale active avg $228.64 in compsDraft.recommended_list_price
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { onRequestGet as getItemHandler, onRequestPut as putItemHandler } from '../functions/api/items/[id].js';
import { onRequestGet as listItemsHandler } from '../functions/api/items/index.js';
import { computePricingFloors } from '../functions/utils/auction.js';
import { computeFeeBreakdown, computeTargetPriceFromMargin } from '../src/utils/feeEngine.js';
import { resolveSingleSuggestedPrice, extractMarketPriceContext } from '../src/utils/listingPrice.js';
import {
  buildFormFromItem,
  buildItemPayloadFromForm,
  isItemFormDirty,
  applyHydrationToBaseline
} from '../src/utils/itemFormMapper.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const SHARED_CONDITION_TEXT = 'Clean barrel, crisp autograph with hologram intact.';

const LIVE_MCGRIFF_ID = 'item-e0552ddd-c68f-48e9-b61a-617cac4e31d8';

function makeLiveMcGriffRow() {
  return {
    id: LIVE_MCGRIFF_ID,
    user_id: 'user-owner-1',
    sku: 'OP-260727-PBHM',
    item_name: 'Fred McGriff Signed Autographed Louisville Slugger Bat',
    category: 'Bat',
    athlete_person: 'Fred McGriff',
    brand: 'Louisville Slugger',
    authenticator: 'JSA',
    cert_number: 'PBHM12345',
    cert_verified: 1,
    item_condition: 'Like New',
    condition_notes: SHARED_CONDITION_TEXT,
    status: 'Listed',
    listing_status: 'Active',
    platform: 'eBay',
    ebay_listing_id: '336898745307',
    date_listed: '2026-11-15',
    current_list_price: 114.99,
    buy_it_now_price: null,
    original_list_price: null,
    floor_price: 98.93,
    min_sell_price: 98.93,
    true_total_cost: 79.82,
    unit_price: 72.00,
    est_shipping_cost: 14.50,
    buyer_shipping_cost: 12.99,
    platform_fee_pct: 0.136,
    platform_flat_fee: 0.40,
    boost_pct: 0.02,
    ebay_promoted_rate: 2,
    target_margin_pct: 0.15,
    recommended_list_price: 228.64,
    active_avg: 228.64,
    platform_listings: [],
    attributes: JSON.stringify({
      brand: 'Louisville Slugger',
      category_id: '27261',
      category_path: 'Sports Mem, Cards & Fan Shop > Autographs-Original > Baseball-MLB > Bats',
      condition_notes: SHARED_CONDITION_TEXT,
      condition_subheader: SHARED_CONDITION_TEXT,
      ebay_aspects: {
        Brand: 'Louisville Slugger',
        'Brand:': 'Louisville Slugger',
        Player: ['Fred McGriff']
      },
      ebay_aspects_required: ['Brand', 'Player']
    })
  };
}

const LIVE_SNAPSHOT_DATA = Object.freeze({
  item_id: LIVE_MCGRIFF_ID,
  latest_successful_snapshot: {
    id: 'snap-mcgriff-live',
    status: 'success',
    valid_count: 9,
    median_landed: 235.98,
    p25_landed: 200.00,
    p75_landed: 269.99,
    min_landed: 185.00,
    max_landed: 299.99,
    subrequest_count: 2
  },
  entries: Array.from({ length: 9 }, (_, i) => ({
    id: `entry-${i + 1}`,
    source: 'ebay_browse',
    is_valid: 1,
    comp_title: `Fred McGriff Signed Bat Comp ${i + 1}`,
    list_price: 220 + i,
    shipping_fee: 10,
    landed_cost: 230 + i
  })),
  sold_comps: [],
  guidance: {
    benchmark: 235.98,
    benchmark_source: 'active_browse',
    benchmark_label: 'Current asking prices (not sold prices)',
    valid_count: 9,
    sold_count: 0,
    active_valid_count: 9,
    confidence: 'high',
    freshness: 'fresh',
    p25_landed: 200.00,
    median_landed: 235.98,
    p75_landed: 269.99,
    min_landed: 185.00,
    max_landed: 299.99,
    suggested_price: 222.99,
    floor_price: 98.93,
    position: 'below_market',
    reprice_locked: false,
    can_reprice: true
  }
});

function createMockDb(row) {
  let storedRow = { ...row };
  const makeStmt = (sql) => {
    const stmt = {
      sql,
      bindings: [],
      bind(...args) {
        stmt.bindings = args;
        return stmt;
      },
      async first() {
        const s = sql.toLowerCase();
        if (s.includes('select count(*)')) return { total: 1 };
        if (s.includes('from auction_items') && s.includes('where i.id = ?')) return { ...storedRow };
        if (s.includes('from auction_items') && s.includes('where id = ?')) return { ...storedRow };
        if (s.includes('from users')) return { id: 'user-owner-1', is_admin: 1, token_version: 1 };
        return null;
      },
      async all() {
        const s = sql.toLowerCase();
        if (s.includes('from auction_items') && s.includes('bundle_parent_id = ?')) return { results: [] };
        if (s.includes('from auction_items')) return { results: [{ ...storedRow }] };
        return { results: [] };
      },
      async run() {
        if (sql.toLowerCase().includes('update auction_items')) {
          throw new Error('D1 row must not be mutated during read or dry_run preview');
        }
        return { meta: { changes: 0 } };
      }
    };
    return stmt;
  };
  return {
    getRawAttributes: () => storedRow.attributes,
    prepare: makeStmt,
    async batch(stmts) {
      return Promise.all(stmts.map(st => st.run()));
    }
  };
}

function makeMuseRequest(url, method = 'GET', body = undefined) {
  const init = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Muse-Api-Key': 'test-key-redacted'
    }
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const req = new Request(url, init);
  setMuseAuthPayload(req, { userId: 'user-owner-1', authMethod: 'muse_api_key', role: 'muse' });
  return req;
}

describe('MUSE HOLD f3e4af0b regression suite (OP-260727-PBHM live shape)', () => {
  it('(#7) GET /api/v1/items/:id, GET /api/items, and PUT dry_run return strictly one Brand key and never mutate D1', async () => {
    const db = createMockDb(makeLiveMcGriffRow());
    const env = { DB: db, JWT_SECRET: 'test-secret' };

    const getRes = await getItemHandler({
      request: makeMuseRequest(`https://techtrekgt.com/outpost/api/v1/items/${LIVE_MCGRIFF_ID}`),
      env
    });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();

    assert.deepEqual(Object.keys(getJson.item.ebay_aspects).sort(), ['Brand', 'Player']);
    assert.equal(getJson.item.ebay_aspects.Brand, 'Louisville Slugger');
    assert.equal('Brand:' in getJson.item.ebay_aspects, false);

    const parsedGetAttrs = JSON.parse(getJson.item.attributes);
    assert.deepEqual(Object.keys(parsedGetAttrs.ebay_aspects).sort(), ['Brand', 'Player']);
    assert.equal('Brand:' in parsedGetAttrs.ebay_aspects, false);

    // Backing D1 row untouched
    assert.equal('Brand:' in JSON.parse(db.getRawAttributes()).ebay_aspects, true);

    const listRes = await listItemsHandler({
      request: makeMuseRequest('https://techtrekgt.com/outpost/api/items'),
      env
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal('Brand:' in listJson.items[0].ebay_aspects, false);
    assert.equal('Brand:' in JSON.parse(listJson.items[0].attributes).ebay_aspects, false);

    const previewRes = await putItemHandler({
      request: makeMuseRequest(
        `https://techtrekgt.com/outpost/api/v1/items/${LIVE_MCGRIFF_ID}`,
        'PUT',
        { dry_run: true, notes: 'preview only' }
      ),
      env
    });
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.equal(previewJson.dry_run, true);
    const aspectDiff = (previewJson.fields || []).find(f => f.field === 'ebay_aspects');
    assert.ok(aspectDiff, 'PUT dry_run fields must include ebay_aspects');
    assert.equal('Brand:' in (aspectDiff.proposed_value || {}), false);
    assert.equal(aspectDiff.proposed_value.Brand, 'Louisville Slugger');
  });

  it('(#12) single Suggested price prefers live snapshot ($222.99) over stale active avg ($228.64) and populates grid median/range', async () => {
    const row = makeLiveMcGriffRow();
    const compsDraft = {
      recommended_list_price: '228.64',
      active_comp_1: '219.99',
      active_comp_2: '228.64',
      active_comp_3: '237.29'
    };

    const ctx = extractMarketPriceContext({
      compsDraft,
      snapshotData: LIVE_SNAPSHOT_DATA,
      soldSlots: [],
      activeSlots: [219.99, 228.64, 237.29]
    });
    assert.equal(ctx.compsRecommended, 222.99);
    assert.equal(ctx.landedMedian, 235.98);
    assert.deepEqual(ctx.marketRange, { min: 200.00, max: 269.99, basis: 'landed' });

    const single = resolveSingleSuggestedPrice({
      compsRecommended: ctx.compsRecommended,
      targetAskingPrice: 117.77,
      storedSuggestedPrice: 113.77,
      soldCount: ctx.soldCount,
      activeCount: ctx.activeCount,
      landedMedian: ctx.landedMedian,
      targetMarginPct: 15
    });
    assert.equal(single.price, 222.99);
    assert.equal(single.basis, 'Suggested $222.99, based on 9 active comps, landed median $235.98, no sold comps');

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
      const form = buildFormFromItem(row);

      const html = renderToString(React.createElement(EditTabListing, {
        item: row,
        form,
        updateField: () => {},
        compsDraft,
        updateCompDraft: () => {},
        handleSaveComps: () => {},
        snapshotData: LIVE_SNAPSHOT_DATA,
        platformListings: []
      })).replace(/<!--[\s\S]*?-->/g, '');

      const suggestedMatch = html.match(/data-testid="single-suggested-price">([^<]+)</);
      assert.ok(suggestedMatch, 'single-suggested-price element must render');
      assert.equal(suggestedMatch[1].trim(), '$222.99');
      assert.equal(html.includes('Suggested $228.64'), false, 'stale $228.64 Suggested label must not render');

      assert.ok(html.includes('Market median (landed)'));
      assert.ok(html.includes('$235.98'), 'Market median (landed) must show $235.98');
      assert.ok(html.includes('$200.00 - $269.99'), 'Market range must show $200.00 - $269.99');
      assert.equal(
        /Market median \(landed\)<\/span><strong[^>]*>--<\/strong>/.test(html),
        false,
        'Market median (landed) must not render --'
      );
      assert.equal(
        /Market range[^<]*<\/span><strong[^>]*>--<\/strong>/.test(html),
        false,
        'Market range must not render --'
      );
    } finally {
      await vite.close();
    }
  });

  it('(#12) verifies exact Floor ($98.93) / Cost-plus ($117.77) vs earlier fixture ($112.23 / $129.06) math', () => {
    const liveFloor = computePricingFloors({
      true_total_cost: 79.82,
      est_shipping_cost: 14.50,
      buyer_shipping_cost: 12.99,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      boost_pct: 0.02,
      target_margin_pct: 0.15
    });
    assert.equal(liveFloor.min_sell_price, 98.93);
    assert.equal(liveFloor.suggested_list_price, 113.77);

    const liveBreakdownAtFloor = computeFeeBreakdown({
      sellPrice: 98.93,
      cogs: 79.82,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      ebay_promoted_rate: 2,
      buyer_shipping_cost: 12.99,
      est_shipping_cost: 14.50
    });
    assert.equal(liveBreakdownAtFloor.netProfit, 0);

    const liveCostPlus = computeTargetPriceFromMargin(79.82, 0.15, 0.136, 0.02, 14.50, 0.40, 12.99);
    assert.equal(liveCostPlus, 117.77);

    const oldFixtureFloor = computePricingFloors({
      true_total_cost: 79.82,
      est_shipping_cost: 14.50,
      buyer_shipping_cost: 0,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      boost_pct: 0.02,
      target_margin_pct: 0.15
    });
    assert.equal(oldFixtureFloor.min_sell_price, 112.23);
    assert.equal(oldFixtureFloor.suggested_list_price, 129.06);
  });

  it('(#12) starts pristine on open (isDirty === false) with identical condition notes/subheader and duplicate Brand:, preserving fields on save', () => {
    const row = makeLiveMcGriffRow();
    const form = buildFormFromItem(row);
    const initialForm = buildFormFromItem(row);

    assert.equal(isItemFormDirty(form, initialForm), false);
    assert.equal(form.condition_notes, SHARED_CONDITION_TEXT);
    assert.equal(form.condition_subheader, SHARED_CONDITION_TEXT);
    assert.deepEqual(Object.keys(form.ebay_aspects).sort(), ['Brand', 'Player']);

    // Background taxonomy/category hydration must not dirty untouched keys
    const hydratedPatch = {
      category_path: 'Sports Mem, Cards & Fan Shop > Bats',
      ebay_aspects_required: ['Brand', 'Player', 'Sport']
    };
    const nextForm = { ...form, ...hydratedPatch };
    const nextInitial = applyHydrationToBaseline(form, initialForm, hydratedPatch);
    assert.equal(isItemFormDirty(nextForm, nextInitial), false);

    // User edits still flip dirty immediately and are not swallowed by baseline hydration
    const userEditedForm = { ...nextForm, current_list_price: '124.99' };
    assert.equal(isItemFormDirty(userEditedForm, nextInitial), true);
    const afterLateHydration = applyHydrationToBaseline(userEditedForm, nextInitial, { current_list_price: '114.99' });
    assert.equal(afterLateHydration.current_list_price, '114.99');

    // Save payload preserves condition_subheader and condition_notes without silent data loss
    const payload = buildItemPayloadFromForm(nextForm);
    assert.equal(payload.condition_subheader, SHARED_CONDITION_TEXT);
    assert.equal(payload.condition_notes, SHARED_CONDITION_TEXT);
    assert.deepEqual(Object.keys(payload.ebay_aspects).sort(), ['Brand', 'Player']);
  });

  it('(#12) owner-facing UI files contain zero banned raw API/tech strings', () => {
    const bannedPatterns = [
      { label: 'Finances API', re: /Finances API/ },
      { label: 'Sell Analytics API', re: /Sell Analytics API/ },
      { label: 'OAuth Connected', re: /OAuth Connected/ },
      { label: 'MARKETPLACE_ACCOUNT_DELETION rendered', re: /\{[^}]*\.topic\}(?!\))/ },
      { label: 'subreq badge', re: /\bsubreq\b/ },
      { label: 'UTF-16', re: /UTF-16/ },
      { label: 'Persists to D1 cross-platform tracker', re: /Persists to D1 cross-platform tracker/ }
    ];

    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.jsx')) files.push(full);
      }
    };
    walk(path.join(outpostRoot, 'src/components'));

    for (const full of files) {
      const rel = path.relative(outpostRoot, full).replace(/\\/g, '/');
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        // Skip JS comments
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        for (const { label, re } of bannedPatterns) {
          if (label === 'subreq badge' && /last_pull_subreqs|subrequest/i.test(line) && !/\bsubreq\b/.test(line)) continue;
          if (label === 'MARKETPLACE_ACCOUNT_DELETION rendered' && !rel.includes('WebhookStatusCard')) continue;
          assert.equal(re.test(line), false, `Found "${label}" in ${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }

    const webhookCard = fs.readFileSync(path.join(outpostRoot, 'src/components/WebhookStatusCard.jsx'), 'utf8');
    assert.ok(webhookCard.includes('formatWebhookTopicLabel'));
    assert.ok(webhookCard.includes('Account Deletion Notice'));
  });
});
