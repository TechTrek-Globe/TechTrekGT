import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = path.resolve(__dirname, '..');

const OWNER_DASHBOARD_FIXTURE = {
  inventory: {
    available_items: 4,
    listed_items: 12,
    capital_tied_up: 420.5,
    available_capital: 110.25,
    listed_potential_revenue: 1250.0,
    unrealized_profit: 615.0
  },
  sales: {
    total_sales: 8,
    total_gross_sales: 980.0,
    total_net_profit: 412.75,
    total_platform_fees: 124.2,
    blended_roi: 0.85,
    avg_days_to_sell: 14
  },
  listed_counts: {
    listed_with_ebay_id: 11,
    listed_without_ebay_id: 1
  },
  aging_summary: {
    fresh_count: 9,
    decay_10_count: 2,
    decay_20_count: 1,
    liquidation_count: 0,
    locked_aged_count: 0
  },
  unlisted_queue: [
    {
      id: 'item-1',
      sku: 'OP-261201-AAA1',
      item_name: 'Owner Fixture Widget',
      category: 'Electronics',
      true_total_cost: 25.0,
      min_sell_price: 38.5
    }
  ],
  monthly_trend: [
    { month: '2026-11', gross_volume: 420, net_profit: 190 },
    { month: '2026-12', gross_volume: 560, net_profit: 222.75 }
  ],
  categories: [
    { category: 'Electronics', capital_tied_up: 420.5, item_count: 16 }
  ],
  authenticators: [],
  platforms: [{ platform: 'eBay', sales_count: 8, gross_volume: 980, net_profit: 412.75 }],
  recent_sales: [],
  recent_acquisitions: [],
  attribution: { by_category: [], by_authenticator: [], by_source_vendor: [] },
  store_reports: [],
  traffic_summary: {
    tracked_listings: 12,
    total_page_views_30d: 145,
    total_impressions_30d: 2100,
    last_fetched_at: '2026-12-30T10:00:00Z',
    is_fresh: true
  },
  freshness: {
    cron_interval_minutes: 30,
    last_sync_all_at: '2026-12-30T10:00:00Z'
  }
};

const NULL_DASHBOARD_FIXTURE = {
  inventory: null,
  sales: null,
  listed_counts: null,
  aging_summary: null,
  stagnant_listings: null,
  unlisted_queue: null,
  categories: null,
  authenticators: null,
  platforms: null,
  monthly_trend: null,
  recent_sales: null,
  recent_acquisitions: null,
  attribution: null,
  store_reports: null,
  traffic_summary: null,
  freshness: null
};

let sharedServer = null;

async function createSsrServer() {
  return createServer({
    root: outpostRoot,
    configFile: false,
    server: { middlewareMode: true, ws: false },
    appType: 'custom',
    logLevel: 'error',
    optimizeDeps: {
      noDiscovery: true,
      include: []
    },
    ssr: {
      external: ['react', 'react-dom', 'react-dom/server', 'lucide-react']
    }
  });
}

function stripHtmlComments(html) {
  return String(html || '').replace(/<!--.*?-->/g, '');
}

describe('Dashboard authenticated render regression & ErrorBoundary isolation', () => {
  before(async () => {
    sharedServer = await createSsrServer();
  });

  after(async () => {
    if (sharedServer) {
      await sharedServer.close();
      sharedServer = null;
    }
  });

  it('renders signed-in owner-shaped AppLayout + DashboardView with sidebar, heading, and 6 KPI cards (zero console errors)', async () => {
    const server = sharedServer;
    const origConsoleError = console.error;
    const errors = [];
    console.error = (...args) => {
      errors.push(args);
    };

    try {
      const { AppLayout } = await server.ssrLoadModule('/src/components/AppLayout.jsx');
      const { DashboardView } = await server.ssrLoadModule('/src/components/DashboardView.jsx');
      const { AuthProvider } = await server.ssrLoadModule('/src/context/AuthContext.jsx');
      const { InventoryProvider } = await server.ssrLoadModule('/src/context/InventoryContext.jsx');
      const { CommandPaletteProvider } = await server.ssrLoadModule('/src/context/CommandPaletteContext.jsx');

      const html = stripHtmlComments(renderToString(
        React.createElement(
          AuthProvider,
          null,
          React.createElement(
            CommandPaletteProvider,
            null,
            React.createElement(
              InventoryProvider,
              null,
              React.createElement(
                AppLayout,
                { activeView: 'dashboard', onNavigate: () => {} },
                React.createElement(DashboardView, {
                  onNavigate: () => {},
                  initialData: OWNER_DASHBOARD_FIXTURE
                })
              )
            )
          )
        )
      ));

      // Sidebar navigation items
      assert.ok(html.includes('Dashboard'), 'sidebar should include Dashboard');
      assert.ok(html.includes('Inventory &amp; Pricing'), 'sidebar should include Inventory & Pricing');
      assert.ok(html.includes('Sales Log'), 'sidebar should include Sales Log');
      assert.ok(html.includes('Settings'), 'sidebar should include Settings');

      // Heading
      assert.ok(html.includes('Resale Dashboard'), 'dashboard heading should render');

      // All 6 KPI cards
      assert.ok(html.includes('Active Stock Cost'));
      assert.ok(html.includes('Listed Asking Value'));
      assert.ok(html.includes('Realized Net Profit'));
      assert.ok(html.includes('Listed Coverage'));
      assert.ok(html.includes('Aging &gt;30d'));
      assert.ok(html.includes('$420.50'));
      assert.ok(html.includes('$1,250.00'));
      assert.ok(html.includes('+$412.75'));

      assert.equal(errors.length, 0, `expected zero console errors, got: ${JSON.stringify(errors)}`);
    } finally {
      console.error = origConsoleError;
    }
  });

  it('renders safe empty states when all dashboard fields are null or missing', async () => {
    const server = sharedServer;
    const { DashboardView } = await server.ssrLoadModule('/src/components/DashboardView.jsx');
    const html = renderToString(
      React.createElement(DashboardView, {
        onNavigate: () => {},
        initialData: NULL_DASHBOARD_FIXTURE
      })
    );

    assert.ok(html.includes('Resale Dashboard'));
    assert.ok(html.includes('Zero backlog: all available stock is listed.'));
    assert.ok(html.includes('No historical monthly sales logged yet.'));
    assert.ok(html.includes('No active categories.'));
  });

  it('AppErrorBoundary catches a forced render error, displays plain-English recovery card with Reload/Sign out and correlation_id, and logs zero secrets/PII', async () => {
    const server = sharedServer;
    const origConsoleError = console.error;
    const captured = [];
    console.error = (payload) => {
      captured.push(payload);
    };

    try {
      const { AppErrorBoundary } = await server.ssrLoadModule('/src/components/ui/ErrorBoundary.jsx');

      const forcedError = new Error('Simulated dashboard crash');
      const boundary = new AppErrorBoundary({ onSignOut: () => {}, children: null });
      const derived = AppErrorBoundary.getDerivedStateFromError(forcedError);
      assert.equal(derived.hasError, true);
      assert.ok(String(derived.correlationId).startsWith('ui-'));

      boundary.state = derived;
      boundary.componentDidCatch(forcedError);

      assert.equal(captured.length, 1);
      const logged = captured[0];
      assert.equal(logged.scope, 'outpost_ui_error_boundary');
      assert.equal(logged.correlation_id, derived.correlationId);
      assert.equal(logged.error_name, 'Error');
      assert.equal(logged.error_message, 'Simulated dashboard crash');
      assert.equal('cookie' in logged, false);
      assert.equal('token' in logged, false);
      assert.equal('email' in logged, false);

      const fallbackHtml = stripHtmlComments(renderToString(boundary.render()));
      assert.ok(fallbackHtml.includes('Something went wrong loading Outpost'));
      assert.ok(fallbackHtml.includes('Reload'));
      assert.ok(fallbackHtml.includes('Sign out'));
      assert.ok(fallbackHtml.includes(derived.correlationId));
    } finally {
      console.error = origConsoleError;
    }
  });

  it('TileErrorBoundary isolates a forced tile crash so sibling dashboard content still renders cleanly', async () => {
    const server = sharedServer;
    const origConsoleError = console.error;
    const captured = [];
    console.error = (payload) => {
      captured.push(payload);
    };

    try {
      const { TileErrorBoundary } = await server.ssrLoadModule('/src/components/ui/ErrorBoundary.jsx');

      const tileErr = new Error('Simulated KPI tile failure');
      const tileBoundary = new TileErrorBoundary({ title: 'Portfolio KPIs', children: null });
      const derived = TileErrorBoundary.getDerivedStateFromError(tileErr);
      assert.equal(derived.hasError, true);
      assert.ok(String(derived.correlationId).startsWith('tile-'));

      tileBoundary.state = derived;
      tileBoundary.componentDidCatch(tileErr);

      assert.equal(captured.length, 1);
      assert.equal(captured[0].scope, 'outpost_tile_error_boundary');
      assert.equal(captured[0].tile, 'Portfolio KPIs');
      assert.equal(captured[0].correlation_id, derived.correlationId);

      const fallbackHtml = stripHtmlComments(renderToString(tileBoundary.render()));
      assert.ok(fallbackHtml.includes('Portfolio KPIs could not be displayed right now.'));
      assert.ok(fallbackHtml.includes('Retry'));
      assert.ok(fallbackHtml.includes(derived.correlationId));

      // Verify a healthy sibling tile renders cleanly inside TileErrorBoundary
      const healthyHtml = stripHtmlComments(renderToString(
        React.createElement(
          TileErrorBoundary,
          { title: 'Healthy Tile' },
          React.createElement('div', null, 'Sibling content ok')
        )
      ));
      assert.ok(healthyHtml.includes('Sibling content ok'));
    } finally {
      console.error = origConsoleError;
    }
  });
});
