import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  selectAttentionCounts,
  selectCompletenessCounts,
  selectStatusCounts,
  selectPhotoHealth,
  selectPortfolioValue,
  selectAgingRepriceCount
} from '../src/utils/canonicalMetrics.js';
import {
  PLAIN_ENGLISH_LABELS,
  PLAIN_ENGLISH_TOOLTIPS,
  formatQualityScore,
  formatChecksUsed
} from '../src/utils/plainEnglishCopy.js';
import {
  DENSITY_MODES,
  DEFAULT_DENSITY,
  sanitizeDensity,
  DEFAULT_COLUMNS
} from '../src/utils/userSettings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readRel(rel) {
  return fs.readFileSync(path.join(rootDir, rel), 'utf8');
}

describe('Outpost UI Redesign T1: Density, Duplicates, and Plain English', () => {
  describe('canonicalMetrics.js single-source selectors', () => {
    it('computes Attention actionableTotal from critical + warning + actionable only', () => {
      const res = selectAttentionCounts({
        counts: { critical: 2, warning: 5, actionable: 3, info: 9, store_reports_count: 4 }
      });
      assert.equal(res.critical, 2);
      assert.equal(res.warning, 5);
      assert.equal(res.actionable, 3);
      assert.equal(res.actionableTotal, 10);
      assert.equal(res.info, 9);
      assert.equal(res.storeReportsCount, 4);
      assert.ok(res.basis.includes('excludes passive info'));
    });

    it('separates Listing Quality Poor (<60) and Needs Work (60-74)', () => {
      const res = selectCompletenessCounts({
        total: 40,
        avg_score: 78,
        by_grade: { Poor: 3, 'Needs Work': 7 },
        above_market: 4,
        below_market: 2,
        no_snapshot: 5,
        stale: 3
      });
      assert.equal(res.avgScore, 78);
      assert.equal(res.poorCount, 3);
      assert.equal(res.needsWorkCount, 7);
      assert.equal(res.staleOrMissingComps, 8);
      assert.equal(res.basis, 'Listed + Available items');
    });

    it('keeps Outpost item Drafts separate from Facebook drafts', () => {
      const res = selectStatusCounts({ Listed: 10, Available: 5, Draft: 2, 'Kept for Self': 1 }, 18);
      assert.equal(res.all, 18);
      assert.equal(res.draft, 2);
      assert.ok(res.basis.includes('Facebook drafts'));
    });

    it('distinguishes photo link/match issues from <4 photo count gaps', () => {
      const photoSummary = { checked: 12, broken: 1, parity_drift: 2, mismatch_flagged: 1, duplicate_groups: 0 };
      const completenessMap = {
        a: { deductions: [{ code: 'photos_under_4' }] },
        b: { deductions: [{ code: 'photos_none' }] },
        c: { photo_count: 3, deductions: [] },
        d: { photo_count: 6, deductions: [] }
      };
      const res = selectPhotoHealth(photoSummary, completenessMap);
      assert.equal(res.checked, 12);
      assert.equal(res.linkIssuesTotal, 4);
      assert.equal(res.lowOrMissingPhotoCount, 3);
      assert.equal(res.linkBasis, '12 checked');
      assert.ok(res.countBasis.includes('<4'));
    });

    it('labels portfolio value basis explicitly across Dashboard and Inventory scopes', () => {
      const dash = selectPortfolioValue({
        dashboardInventory: { capital_tied_up: 1200, listed_potential_revenue: 3400 }
      });
      assert.equal(dash.costBasis, 'Listed + Available');
      assert.equal(dash.listValueBasis, 'Listed items only');

      const filtered = selectPortfolioValue({
        isFiltered: true,
        filteredCost: 300,
        filteredListValue: 750,
        filteredCount: 2
      });
      assert.equal(filtered.costBasis, 'Filtered (2 items)');
      assert.equal(filtered.listValueBasis, 'Filtered (2 items)');
    });

    it('normalizes aging reprice count and clearance label basis', () => {
      const res = selectAgingRepriceCount({
        fresh_count: 8,
        decay_10_count: 2,
        decay_20_count: 1,
        liquidation_count: 3,
        locked_aged_count: 1
      });
      assert.equal(res.candidatesCount, 6);
      assert.equal(res.clearanceCount, 3);
      assert.ok(res.basis.includes('Listed >30d'));
    });
  });

  describe('plainEnglishCopy.js labels and tooltips', () => {
    it('defines plain-English replacements and keeps Break-Even distinct from Target Margin', () => {
      assert.equal(PLAIN_ENGLISH_LABELS.blendedRoi, 'Return on Sold Cost');
      assert.equal(PLAIN_ENGLISH_LABELS.pipeline, 'Auto-Sync');
      assert.equal(PLAIN_ENGLISH_LABELS.breakEvenFloor, 'Break-Even Price');
      assert.equal(PLAIN_ENGLISH_LABELS.targetMarginFloor, 'Target Margin Price');
      assert.equal(PLAIN_ENGLISH_LABELS.feeDrift, 'Fee Mismatch');
      assert.equal(PLAIN_ENGLISH_LABELS.parityDrift, 'Photo Mismatch');
      assert.equal(PLAIN_ENGLISH_LABELS.liquidation, 'Clearance (90d+)');
      assert.equal(PLAIN_ENGLISH_LABELS.floorMargin, 'Break-Even & Profit');
      assert.equal(formatQualityScore(84.6), 'Quality 85');
      assert.equal(formatChecksUsed(4, 25), '4/25 checks used');
      assert.ok(PLAIN_ENGLISH_TOOLTIPS.breakEvenFloor.includes('$0 profit'));
      assert.ok(PLAIN_ENGLISH_TOOLTIPS.targetMarginFloor.includes('target profit margin'));
    });
  });

  describe('userSettings.js density defaults and column width', () => {
    it('defaults to compact density and sanitizes unknown values', () => {
      assert.deepEqual(DENSITY_MODES, ['compact', 'comfortable']);
      assert.equal(DEFAULT_DENSITY, 'compact');
      assert.equal(sanitizeDensity(undefined), 'compact');
      assert.equal(sanitizeDensity('weird'), 'compact');
      assert.equal(sanitizeDensity('comfortable'), 'comfortable');

      const actionsCol = DEFAULT_COLUMNS.find(c => c.key === 'actions');
      assert.equal(actionsCol.minWidth, 150);
      assert.equal(actionsCol.defaultWidth, 156);
    });
  });

  describe('T1 structural and bloat-removal invariants', () => {
    it('removes obsolete duplicate widgets', () => {
      assert.equal(fs.existsSync(path.join(rootDir, 'src/components/inventory/InventoryMetricsStrip.jsx')), false);
      assert.equal(fs.existsSync(path.join(rootDir, 'src/components/inventory/SavedViewsBar.jsx')), false);
    });

    it('wires global density toggle, Dashboard secondary reports, single Inventory band, and labeled row actions', () => {
      const appLayout = readRel('src/components/AppLayout.jsx');
      assert.ok(appLayout.includes('data-testid="global-density-toggle"'));
      assert.ok(appLayout.includes('selectAttentionCounts'));

      const dash = readRel('src/components/DashboardView.jsx');
      assert.ok(dash.includes('data-testid="dashboard-secondary-reports"'));
      assert.ok(dash.includes('data-testid="dashboard-traffic-summary"'));
      assert.ok(dash.includes('id="dash-sync-all-btn"'));
      assert.equal(dash.includes('ListedCountsBadge'), false);

      const alerts = readRel('src/components/dashboard/MarketAlertsPanel.jsx');
      assert.equal(alerts.includes('healthAlerts'), false);

      const cmdBar = readRel('src/components/inventory/InventoryCommandBar.jsx');
      assert.ok(cmdBar.includes('data-testid="inventory-control-band"'));
      assert.equal(cmdBar.includes('id="inventory-status-filter"'), false);

      const row = readRel('src/components/inventory/InventoryGridRow.jsx');
      assert.match(row, />\s*Edit\s*<\/button>/);
      assert.ok(row.includes('Fix now'));
      assert.ok(row.includes('aria-haspopup="menu"'));
      const fixHandlerBlock = row.slice(row.indexOf('const openInAppFix'), row.indexOf('const isEven ='));
      assert.equal(fixHandlerBlock.includes('window.open('), false);
      assert.equal(fixHandlerBlock.includes('target="_blank"'), false);
    });

    it('contains zero U+2014 em dashes across all T1 touched/added files', () => {
      const files = [
        'src/utils/plainEnglishCopy.js',
        'src/utils/canonicalMetrics.js',
        'src/utils/userSettings.js',
        'src/index.css',
        'src/context/InventoryContext.jsx',
        'src/components/AppLayout.jsx',
        'src/components/DashboardView.jsx',
        'src/components/dashboard/MarketAlertsPanel.jsx',
        'src/components/InventoryHubView.jsx',
        'src/components/inventory/InventoryCommandBar.jsx',
        'src/components/inventory/InventoryDataGrid.jsx',
        'src/components/inventory/InventoryGridRow.jsx',
        'tests/outpost-ui-redesign-t1.test.js'
      ];
      for (const rel of files) {
        assert.equal(readRel(rel).includes('\u2014'), false, `${rel} must not contain U+2014 em dash`);
      }
    });
  });
});
