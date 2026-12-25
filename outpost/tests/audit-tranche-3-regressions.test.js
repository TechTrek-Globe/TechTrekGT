import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SALES_COLUMNS } from '../src/utils/userSettings.js';
import { formatCaseBadgeLabel } from '../src/utils/orderFormatting.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('MUSE Audit Tranche 3 Regressions (#11, #12, #15)', () => {
  describe('#11 Horizontal overflow and Sales Ledger column budgets', () => {
    it('wraps InventoryCommandBar right action group so Reprice Engine, + Invoice, and Refresh never clip', () => {
      const cmdBar = readRel('src/components/inventory/InventoryCommandBar.jsx');
      assert.ok(cmdBar.includes('flex flex-wrap items-center gap-1.5 min-w-0 max-w-full'), 'InventoryCommandBar right group must wrap');
      assert.equal(cmdBar.includes('flex items-center gap-1.5 flex-shrink-0 ml-auto'), false, 'Old non-wrapping right group must be removed');
      assert.ok(cmdBar.includes('Reprice Engine'));
      assert.ok(cmdBar.includes('+ Invoice'));
      assert.ok(cmdBar.includes('id="refresh-btn"'));
    });

    it('fits DEFAULT_SALES_COLUMNS within 1280px desktop content area inside overflow-x-auto', () => {
      const totalDefaultWidth = DEFAULT_SALES_COLUMNS.reduce((sum, col) => sum + col.defaultWidth, 0);
      const totalMinWidth = DEFAULT_SALES_COLUMNS.reduce((sum, col) => sum + col.minWidth, 0);
      assert.ok(totalDefaultWidth <= 980, `Expected defaultWidth sum <= 980px for 1280px viewport, got ${totalDefaultWidth}px`);
      assert.ok(totalMinWidth <= 880, `Expected minWidth sum <= 880px, got ${totalMinWidth}px`);

      const salesSrc = readRel('src/components/SalesLogView.jsx');
      assert.ok(salesSrc.includes('overflow-x-auto overflow-y-auto flex-1 min-h-0 relative max-w-full'));
      assert.ok(salesSrc.includes('flex flex-wrap items-center gap-1 min-w-0 max-w-full'));
      assert.equal(salesSrc.includes('flex items-center gap-1 flex-shrink-0 ml-auto'), false);
    });
  });

  describe('#12 Inventory search empty state and Filtered vs All Inventory totals', () => {
    it('renders working Reset Filters button in both InventoryDataGrid and PricingCardGrid empty states', () => {
      const hub = readRel('src/components/InventoryHubView.jsx');
      assert.ok(hub.includes('const handleResetFilters = useCallback'));
      assert.ok(hub.includes('const hasActiveFilters = Boolean('));
      assert.ok(hub.includes('onResetFilters={handleResetFilters}'));

      const grid = readRel('src/components/inventory/InventoryDataGrid.jsx');
      assert.ok(grid.includes('Reset Filters'));
      assert.ok(grid.includes('onClick={onResetFilters}'));

      const cardGrid = readRel('src/components/inventory/PricingCardGrid.jsx');
      assert.ok(cardGrid.includes('Reset Filters'));
      assert.ok(cardGrid.includes('onClick={onResetFilters}'));
    });

    it('labels COGS and Value totals explicitly as Filtered vs All Inventory', () => {
      const cmdBar = readRel('src/components/inventory/InventoryCommandBar.jsx');
      assert.ok(cmdBar.includes("isFiltered ? 'Filtered COGS' : 'All Inventory COGS'"));
      assert.ok(cmdBar.includes("isFiltered ? 'Filtered Val' : 'All Inventory Val'"));
      assert.ok(cmdBar.includes('isFiltered || totalCost > 0 || totalListValue > 0'));

      const strip = readRel('src/components/inventory/InventoryMetricsStrip.jsx');
      assert.ok(strip.includes("const scopeLabel = isFiltered ? 'Filtered' : 'All Inventory';"));
      assert.ok(strip.includes('{scopeLabel} COGS'));
      assert.ok(strip.includes('{scopeLabel} Value'));
    });
  });

  describe('#15 Copy spacing, ReturnReconcilePreviewModal enums, aria-labels, and dark contrast', () => {
    it('pluralizes item, category, entity, and sale counts cleanly with spaces', () => {
      const dash = readRel('src/components/DashboardView.jsx');
      assert.ok(dash.includes("agingSummary.aging_candidates_count === 1 ? 'item' : 'items'"));
      assert.ok(dash.includes("c.item_count === 1 ? 'item' : 'items'"));
      assert.ok(dash.includes("categories.length === 1 ? 'category' : 'categories'"));
      assert.ok(dash.includes("authenticators.length === 1 ? 'entity' : 'entities'"));
      assert.ok(dash.includes("p.sales_count === 1 ? 'sale' : 'sales'"));

      const strip = readRel('src/components/inventory/InventoryMetricsStrip.jsx');
      assert.ok(strip.includes("activeItems.length === 1 ? 'item' : 'items'"));

      const grid = readRel('src/components/inventory/InventoryDataGrid.jsx');
      assert.ok(grid.includes("pagination.total === 1 ? 'item' : 'items'"));

      const cardGrid = readRel('src/components/inventory/PricingCardGrid.jsx');
      assert.ok(cardGrid.includes("pagination.total === 1 ? 'item' : 'items'"));
    });

    it('formats case_type and case_status in ReturnReconcilePreviewModal via orderFormatting.js', () => {
      const modal = readRel('src/components/operations/ReturnReconcilePreviewModal.jsx');
      assert.ok(modal.includes("import { formatCaseBadgeLabel } from '../../utils/orderFormatting'"));
      assert.ok(modal.includes('formatCaseBadgeLabel(caseItem.case_type, caseItem.case_status)'));
      assert.equal(modal.includes('{caseItem.case_type} ({caseItem.case_status})'), false);
      assert.equal(formatCaseBadgeLabel('CANCELLATION:CANCELED', ''), 'Cancellation: Cancelled');
      assert.equal(formatCaseBadgeLabel('return', 'READY_FOR_SHIPPING'), 'Return: Ready for Shipping');
    });

    it('provides descriptive aria-labels on icon-only toolbar and row buttons', () => {
      const cmdBar = readRel('src/components/inventory/InventoryCommandBar.jsx');
      assert.ok(cmdBar.includes('aria-label="Clear search"'));
      assert.ok(cmdBar.includes('aria-label="Refresh inventory"'));
      assert.ok(cmdBar.includes('aria-label="Table view"'));
      assert.ok(cmdBar.includes('aria-label="Pricing cards view"'));

      const row = readRel('src/components/inventory/InventoryGridRow.jsx');
      assert.ok(row.includes('aria-label={item.ebay_listing_id ? `Pull from eBay listing'));
      assert.ok(row.includes('aria-label={`Edit details for'));
      assert.ok(row.includes('aria-label={`Record sale for'));
      assert.ok(row.includes('aria-label={item.status === \'Sold\''));

      const sales = readRel('src/components/SalesLogView.jsx');
      assert.ok(sales.includes('aria-label="Clear search"'));
      assert.ok(sales.includes('aria-label="Refresh sales list"'));
      assert.ok(sales.includes('aria-label={`Edit sale details for'));
      assert.ok(sales.includes('aria-label={`Delete sale and revert'));

      const dash = readRel('src/components/DashboardView.jsx');
      assert.ok(dash.includes('aria-label="Refresh dashboard metrics"'));
    });

    it('upgrades low-contrast muted labels in touched Inventory and Dashboard surfaces', () => {
      const strip = readRel('src/components/inventory/InventoryMetricsStrip.jsx');
      assert.equal(strip.includes('text-slate-500'), false);
      assert.equal(strip.includes('text-emerald-500/80'), false);

      const grid = readRel('src/components/inventory/InventoryDataGrid.jsx');
      assert.equal(grid.includes('text-slate-600 mt-1'), false);

      const cardGrid = readRel('src/components/inventory/PricingCardGrid.jsx');
      assert.equal(cardGrid.includes('text-slate-600 mt-1'), false);

      const cmdBar = readRel('src/components/inventory/InventoryCommandBar.jsx');
      assert.equal(cmdBar.includes('text-amber-500/70'), false);
      assert.equal(cmdBar.includes('text-blue-500/70'), false);
      assert.equal(cmdBar.includes('text-emerald-500/70'), false);
    });
  });

  describe('Hygiene: zero em dashes across Tranche 3 files', () => {
    it('contains zero U+2014 em dashes', () => {
      const files = [
        'src/components/inventory/InventoryCommandBar.jsx',
        'src/components/InventoryHubView.jsx',
        'src/components/inventory/InventoryMetricsStrip.jsx',
        'src/components/inventory/InventoryDataGrid.jsx',
        'src/components/inventory/PricingCardGrid.jsx',
        'src/components/inventory/InventoryGridRow.jsx',
        'src/components/SalesLogView.jsx',
        'src/components/DashboardView.jsx',
        'src/components/operations/ReturnReconcilePreviewModal.jsx',
        'src/utils/userSettings.js'
      ];
      for (const rel of files) {
        assert.equal(readRel(rel).includes('\u2014'), false, `${rel} must not contain U+2014 em dash`);
      }
    });
  });
});
