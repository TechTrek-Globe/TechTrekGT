/**
 * Phase 2.3 tests: Traffic and listing performance enhancements merged into
 * EditItemModal > Activity (EditTabPerformance.jsx) and compact cached Dashboard
 * summary (zero new tabs, zero extra live eBay calls on Dashboard load).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

import { ITEM_MODAL_TABS } from '../src/utils/itemModalTabs.js';
import {
  getPacificYMD,
  onRequestGet as onAnalyticsGet,
  onRequestPost as onAnalyticsPost,
  formatPlainQuotaSummary
} from '../functions/api/ebay/analytics.js';
import { onRequestGet as onDashboardGet } from '../functions/api/dashboard.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));
const requireFromOutpost = createRequire(path.join(outpostRoot, 'package.json'));

const JWT_SECRET = 'test-jwt-secret-phase23-traffic-bytes';
const USER_ID = 'usr-phase23-owner';

const FORBIDDEN_OWNER_UI_PATTERNS = [
  /sell\.analytics\.readonly/i,
  /Sell Analytics API/i,
  /Browse API/i,
  /Marketplace Insights/i,
  /\bLISTING_VIEWS_TOTAL\b/,
  /\bTOTAL_IMPRESSION_TOTAL\b/,
  /\bLISTING_IMPRESSION_TOTAL\b/,
  /\bCLICK_THROUGH_RATE\b/,
  /\bSALES_CONVERSION_RATE\b/,
  /\bHTTP\s+\d{3}\b/,
  /\bT-1\b/,
  /\u2014/,
  /\u2013/
];

function assertCleanOwnerUi(html, label) {
  for (const re of FORBIDDEN_OWNER_UI_PATTERNS) {
    assert.equal(re.test(html), false, `${label}: leaked forbidden owner copy matching ${re}`);
  }
}

function makeMcGriffTrafficItem() {
  return {
    id: 'item-e0552ddd-c68f-48e9-b61a-617cac4e31d8',
    sku: 'OP-260727-PBHM',
    item_name: 'Fred McGriff Signed Autographed Louisville Slugger Bat',
    status: 'Listed',
    ebay_listing_id: '336898745307',
    date_listed: '2026-11-15'
  };
}

function makeAnalyticsPayload(overrides = {}) {
  const freshIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const dates = ['2026-12-26', '2026-12-27', '2026-12-28'];
  return {
    success: true,
    cached: true,
    stale: false,
    degraded: false,
    degraded_reason: null,
    degraded_message: '',
    capability_flags: { traffic: true },
    reporting_delay_note: 'eBay updates traffic numbers about one day behind.',
    quota_summary: 'Daily checks left: 94 of 100',
    item_id: 'item-e0552ddd-c68f-48e9-b61a-617cac4e31d8',
    ebay_listing_id: '336898745307',
    range_days: 30,
    period_start: '2026-11-29',
    period_end: '2026-12-28',
    listing_start_date: '2026-11-15',
    daily_is_estimated: true,
    pre_listing_only: false,
    fetched_at: freshIso,
    total_impressions: 1200,
    promoted_impressions: 400,
    organic_impressions: 800,
    total_page_views: 42,
    click_through_rate: 3.5,
    sales_conversion_rate: 2.38,
    units_sold: 1,
    dates,
    impressions: [300, 400, 500],
    promoted_impressions_series: [100, 120, 180],
    organic_impressions_series: [200, 280, 320],
    page_views: [10, 14, 18],
    ctr_series: [0.033, 0.035, 0.036],
    conversion_series: [0, 0.0714, 0],
    data_complete: true,
    missing_dates: [],
    quota: {
      daily_limit: 100,
      used: 6,
      remaining: 94,
      resets_at: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
      resets_in_hours: 8
    },
    quota_limited: false,
    quota_warning: '',
    ...overrides
  };
}

describe('Phase 2.3: Traffic and listing performance enhancements', () => {
  it('keeps ITEM_MODAL_TABS unchanged (net tab count change: 0)', () => {
    assert.deepEqual(
      ITEM_MODAL_TABS.map(t => t.id),
      ['details', 'pricing', 'readiness', 'listing', 'activity', 'vine']
    );
    assert.equal(ITEM_MODAL_TABS.length, 6);
  });

  it('EditTabPerformance SSR renders plain header ($0.00), quota, delay note, freshness, and degraded states', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      plugins: [react()],
      server: { middlewareMode: true },
      logLevel: 'silent'
    });

    try {
      const React = requireFromOutpost('react');
      const { renderToString } = requireFromOutpost('react-dom/server');
      const { EditTabPerformance, sanitizeTrafficUiText, getPlainQuotaStatus } = await vite.ssrLoadModule('/src/components/edit/EditTabPerformance.jsx');

      assert.equal(formatPlainQuotaSummary({ daily_limit: 100, remaining: 94 }), 'Daily checks left: 94 of 100');
      assert.equal(formatPlainQuotaSummary({ daily_limit: 100, remaining: 0 }), 'Daily limit reached, resets soon');
      assert.equal(getPlainQuotaStatus({ daily_limit: 100, remaining: 0 }).label, 'Daily limit reached, resets soon');
      assert.equal(
        sanitizeTrafficUiText('Failed with HTTP 502 on Sell Analytics API for sell.analytics.readonly (T-1) TOTAL_IMPRESSION_TOTAL'),
        'Failed with a temporary error on eBay traffic reports for listing traffic access (one day behind) traffic metrics'
      );

      const item = makeMcGriffTrafficItem();
      const baseProps = {
        item,
        form: item,
        loadingAnalytics: false,
        analyticsError: '',
        analyticsRange: 30,
        setAnalyticsRange: () => {},
        onFetchAnalytics: () => {}
      };

      // 1. Fresh linked state
      const freshHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        analytics: makeAnalyticsPayload()
      }));
      assert.ok(freshHtml.includes('$0.00'), 'must show $0.00 cost in owner header');
      assert.ok(freshHtml.includes('Daily checks left: 94 of 100'), 'must show plain quota status');
      assert.ok(freshHtml.includes('eBay updates traffic numbers about one day behind.'), 'must show plain delay note');
      assert.ok(freshHtml.includes('(Fresh)'), 'must show Fresh state');
      assert.ok(freshHtml.includes('Search Appearances'), 'must use plain English Search Appearances');
      assert.ok(freshHtml.includes('Click Rate'), 'must use plain English Click Rate');
      assert.ok(freshHtml.includes('Purchase Rate'), 'must use plain English Purchase Rate');
      assertCleanOwnerUi(freshHtml, 'fresh');

      // 2. Stale / degraded state
      const staleIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const staleHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        analytics: makeAnalyticsPayload({
          fetched_at: staleIso,
          stale: true,
          degraded: true,
          degraded_reason: 'stale_cache',
          degraded_message: 'Showing saved traffic numbers from earlier. eBay updates traffic numbers about one day behind.'
        })
      }));
      assert.ok(staleHtml.includes('data-testid="traffic-degraded-banner"'), 'must render non-blocking degraded banner');
      assert.ok(staleHtml.includes('(Stale)'), 'must show Stale freshness state');
      assertCleanOwnerUi(staleHtml, 'stale');

      // 3. Quota exhausted state
      const quotaHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        analytics: makeAnalyticsPayload({
          quota: { daily_limit: 100, used: 100, remaining: 0, resets_in_hours: 4 },
          quota_limited: true,
          degraded: true,
          degraded_reason: 'quota_limited'
        })
      }));
      assert.ok(quotaHtml.includes('data-testid="traffic-quota-banner"'), 'must render non-blocking quota banner');
      assert.ok(quotaHtml.includes('Daily limit reached, resets soon'), 'must display plain exhausted copy');
      assertCleanOwnerUi(quotaHtml, 'quota-exhausted');

      // 4. Missing capability_flags.traffic permission state
      const missingPermHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        analytics: {
          success: false,
          needsReauth: true,
          degraded: true,
          capability_flags: { traffic: false },
          error: 'Listing traffic access is not enabled yet.'
        }
      }));
      assert.ok(missingPermHtml.includes('data-testid="traffic-permission-banner"'), 'must render non-blocking permission banner');
      assert.ok(missingPermHtml.includes('Settings &gt; Integrations'), 'must guide owner to Settings > Integrations');
      assertCleanOwnerUi(missingPermHtml, 'permission-missing');

      // 5. Empty / error degraded state (no hard error screen, leaks sanitized)
      const errorHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        analytics: null,
        analyticsError: 'HTTP 429 Sell Analytics API sell.analytics.readonly rate limit'
      }));
      assert.ok(errorHtml.includes('data-testid="traffic-empty-banner"'), 'must render non-blocking empty banner');
      assert.ok(errorHtml.includes('Check Again'), 'must keep retry action');
      assertCleanOwnerUi(errorHtml, 'error-empty');

      // 6. Unlinked state references Listing tab
      const unlinkedHtml = renderToString(React.createElement(EditTabPerformance, {
        ...baseProps,
        item: { ...item, ebay_listing_id: '' },
        form: { ...item, ebay_listing_id: '' },
        analytics: null
      }));
      assert.ok(unlinkedHtml.includes('$0.00'), 'unlinked state keeps owner header line');
      assert.ok(unlinkedHtml.includes('Listing</strong> tab'), 'unlinked state points to consolidated Listing tab');
      assertCleanOwnerUi(unlinkedHtml, 'unlinked');
    } finally {
      await vite.close();
    }
  });

  it('Dashboard backend and DashboardView expose cached traffic summary with 0 outbound eBay calls', async () => {
    const token = await createToken({ userId: USER_ID }, JWT_SECRET);
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Unexpected outbound fetch during Dashboard load');
    };

    const freshTs = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const mockDb = {
      prepare(sql) {
        return {
          bind() {
            return {
              _sql: sql,
              async first() {
                if (sql.includes('total_impressions_30d')) {
                  return {
                    tracked_listings: 12,
                    refreshed_listings: 10,
                    total_impressions_30d: 4560,
                    total_page_views_30d: 185,
                    last_fetched_at: freshTs
                  };
                }
                return null;
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(stmts) {
        return stmts.map(() => ({ results: [{}] }));
      }
    };

    let dashJson;
    try {
      const res = await onDashboardGet({
        request: new Request('https://techtrekgt.com/outpost/api/dashboard', {
          headers: { Authorization: `Bearer ${token}` }
        }),
        env: { DB: mockDb, JWT_SECRET }
      });
      assert.equal(res.status, 200);
      dashJson = await res.json();
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(fetchCalls, 0, 'Dashboard load must perform 0 outbound eBay calls');
    assert.ok(dashJson.traffic_summary, 'Dashboard must include cached traffic_summary');
    assert.equal(dashJson.traffic_summary.tracked_listings, 12);
    assert.equal(dashJson.traffic_summary.total_impressions_30d, 4560);
    assert.equal(dashJson.traffic_summary.total_page_views_30d, 185);
    assert.equal(dashJson.traffic_summary.is_fresh, true);
    assert.equal(dashJson.traffic_summary.reporting_delay_note, 'eBay updates traffic numbers about one day behind.');

    // Verify DashboardView source renders compact summary card with plain copy
    const dashViewSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/DashboardView.jsx'), 'utf8');
    assert.ok(dashViewSrc.includes('data-testid="dashboard-traffic-summary"'));
    assert.ok(dashViewSrc.includes('Open Listed Items'));
    assert.ok(dashViewSrc.includes('search appearances'));
  });

  it('analytics.js gates with token-exact scope check, skips quota-exhausted fetch, and emits structured logs', async () => {
    const token = await createToken({ userId: USER_ID }, JWT_SECRET);
    const logs = [];
    const originalLog = console.log;
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    console.log = (...args) => {
      logs.push(args.join(' '));
    };
    globalThis.fetch = async () => {
      fetchCalls += 1;
      throw new Error('Outbound eBay fetch should have been skipped');
    };

    try {
      const makeEnv = (scopesValue, callsToday, cachedRows = []) => ({
        JWT_SECRET,
        TOKEN_ENCRYPTION_KEY: 'test-enc-key-phase23-32-bytes-ok!',
        DB: {
          prepare(sql) {
            return {
              bind() {
                return {
                  async first() {
                    if (sql.includes('SELECT id, item_name, ebay_listing_id')) {
                      return makeMcGriffTrafficItem();
                    }
                    if (sql.includes('SELECT scopes FROM ebay_oauth_tokens')) {
                      return { scopes: scopesValue };
                    }
                    if (sql.includes('COUNT(*) as calls_today')) {
                      return { calls_today: callsToday };
                    }
                    if (sql.includes('FROM auction_sales')) {
                      return { sold_count: 0 };
                    }
                    return null;
                  },
                  async all() {
                    if (sql.includes('FROM listing_traffic')) {
                      return { results: cachedRows };
                    }
                    return { results: [] };
                  },
                  async run() {
                    return { success: true };
                  }
                };
              }
            };
          },
          async batch(stmts) {
            for (const s of stmts) await s.run();
            return [];
          }
        }
      });

      // 1. Substring scope spoof rejected by token-exact check
      const permRes = await onAnalyticsGet({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/analytics?item_id=item-e0552ddd-c68f-48e9-b61a-617cac4e31d8&range=30&force=true', {
          headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trf_test_perm' }
        }),
        env: makeEnv('sell.inventory sell.analytics.readonly.fake', 0)
      });
      assert.equal(permRes.status, 200);
      const permData = await permRes.json();
      assert.equal(permData.needsReauth, true);
      assert.equal(permData.degraded, true);
      assert.equal(permData.capability_flags.traffic, false);
      assert.equal(permData.correlation_id, 'trf_test_perm');
      assert.equal(/sell\.analytics\.readonly/i.test(permData.error), false, 'error copy must not leak raw scope name');
      assert.equal(fetchCalls, 0);

      // POST path also returns plain degraded payload without raw scope name
      const postRes = await onAnalyticsPost({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/analytics/ingest-traffic', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-correlation-id': 'trf_test_post' },
          body: JSON.stringify({ item_id: 'item-e0552ddd-c68f-48e9-b61a-617cac4e31d8', range: 30 })
        }),
        env: makeEnv('sell.inventory', 0)
      });
      const postData = await postRes.json();
      assert.equal(postData.needsReauth, true);
      assert.equal(postData.degraded, true);
      assert.equal(/sell\.analytics\.readonly/i.test(postData.error), false);

      // 2. Quota exhausted skips outbound fetch completely and logs outcome: skipped
      const quotaRes = await onAnalyticsGet({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/analytics?item_id=item-e0552ddd-c68f-48e9-b61a-617cac4e31d8&range=30&force=true', {
          headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trf_test_quota' }
        }),
        env: makeEnv('sell.analytics.readonly', 100)
      });
      assert.equal(quotaRes.status, 200);
      const quotaData = await quotaRes.json();
      assert.equal(quotaData.quota_limited, true);
      assert.equal(quotaData.degraded, true);
      assert.equal(quotaData.degraded_reason, 'quota_limited');
      assert.equal(quotaData.quota_summary, 'Daily limit reached, resets soon');
      assert.equal(fetchCalls, 0, 'quota-exhausted path must skip outbound fetch');

      // 3. Fresh cache hit logs outcome: skipped, reason: cache_fresh
      const nowIso = new Date().toISOString();
      const cachedRows = [];
      for (let d = 30; d >= 1; d--) {
        cachedRows.push({
          traffic_date: getPacificYMD(d),
          impressions_total: 10,
          impressions_search: 6,
          page_views_total: 1,
          click_through_rate: 0.1,
          sales_conversion_rate: 0,
          fetched_at: nowIso
        });
      }
      const cacheRes = await onAnalyticsGet({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/analytics?item_id=item-e0552ddd-c68f-48e9-b61a-617cac4e31d8&range=30', {
          headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trf_test_cache' }
        }),
        env: makeEnv('https://api.ebay.com/oauth/api_scope/sell.analytics.readonly', 5, cachedRows)
      });
      const cacheData = await cacheRes.json();
      assert.equal(cacheData.success, true);
      assert.equal(cacheData.cached, true);
      assert.equal(cacheData.stale, false);
      assert.equal(cacheData.capability_flags.traffic, true);
      assert.equal(cacheData.quota_summary, 'Daily checks left: 95 of 100');
      assert.equal(cacheData.reporting_delay_note, 'eBay updates traffic numbers about one day behind.');
      assert.equal(fetchCalls, 0);

      const parsedLogs = logs.map(l => {
        try { return JSON.parse(l); } catch (_) { return null; }
      }).filter(Boolean);

      assert.ok(parsedLogs.some(l => l.correlation_id === 'trf_test_perm' && l.outcome === 'degraded' && l.reason === 'traffic_scope_missing'));
      assert.ok(parsedLogs.some(l => l.correlation_id === 'trf_test_quota' && l.outcome === 'skipped' && l.reason === 'quota_exhausted'));
      assert.ok(parsedLogs.some(l => l.correlation_id === 'trf_test_cache' && l.outcome === 'skipped' && l.reason === 'cache_fresh'));
    } finally {
      console.log = originalLog;
      globalThis.fetch = originalFetch;
    }

    // Timeout and positional bind invariants preserved in analytics.js
    const analyticsSrc = fs.readFileSync(path.join(outpostRoot, 'functions/api/ebay/analytics.js'), 'utf8');
    assert.ok(analyticsSrc.includes('}, 15000);'), 'must preserve 15000ms outbound timeout');
    assert.equal(analyticsSrc.includes('\u2014'), false, 'zero em dashes in analytics.js');
    assert.equal(analyticsSrc.includes('\u2013'), false, 'zero en dashes in analytics.js');
  });

  it('Hygiene: zero em dashes or en dashes across Phase 2.3 changed files', () => {
    const files = [
      'src/components/edit/EditTabPerformance.jsx',
      'src/components/DashboardView.jsx',
      'functions/api/ebay/analytics.js',
      'functions/api/dashboard.js',
      'tests/phase23-traffic-performance.test.js'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(/[\u2013\u2014]/.test(text), false, `Found em/en dash in ${rel}`);
    }
  });
});
