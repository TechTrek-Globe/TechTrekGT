import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SALES_COLUMNS } from '../src/utils/userSettings.js';
import { SALES_LOG_COPY } from '../src/utils/plainEnglishCopy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));

function readRel(rel) {
  return fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
}

describe('Outpost UI Redesign T4: Sales Log & Settings', () => {
  it('keeps DEFAULT_SALES_COLUMNS compact inside 1920x800 width budget (<= 1620px)', () => {
    assert.equal(DEFAULT_SALES_COLUMNS.length, 12);
    const defaultSum = DEFAULT_SALES_COLUMNS.reduce((acc, c) => acc + c.defaultWidth, 0);
    const minSum = DEFAULT_SALES_COLUMNS.reduce((acc, c) => acc + c.minWidth, 0);
    assert.ok(defaultSum <= 1620, `defaultWidth sum ${defaultSum} must be <= 1620`);
    assert.ok(minSum <= 1620, `minWidth sum ${minSum} must be <= 1620`);
    const actionsCol = DEFAULT_SALES_COLUMNS.find(c => c.key === 'actions');
    assert.ok(actionsCol && actionsCol.defaultWidth >= 120, 'actions column must fit labeled Edit + More');
  });

  it('defines plain-English tab chrome copy for all 5 Sales Log tabs', () => {
    assert.deepEqual(
      Object.keys(SALES_LOG_COPY.tabs).sort(),
      ['fees', 'ledger', 'offers', 'returns', 'shipping']
    );
    for (const [k, meta] of Object.entries(SALES_LOG_COPY.tabs)) {
      assert.ok(meta.title && meta.title.length > 0, `tab ${k} title missing`);
      assert.ok(meta.subtitle && meta.subtitle.length > 0, `tab ${k} subtitle missing`);
    }
    assert.ok(SALES_LOG_COPY.feesLabel.length > 0);
    assert.ok(SALES_LOG_COPY.feesTotalLabel.length > 0);
  });

  it('removes duplicate platform filter, undefined Fees subline, and unlabeled icon-only row actions in SalesLogView', () => {
    const src = readRel('src/components/SalesLogView.jsx');
    assert.equal(src.includes('All Platforms'), false, 'duplicate platform dropdown must be removed');
    assert.equal(src.includes('setPlatformFilter'), false, 'platformFilter state must be removed');
    assert.equal(src.includes('All: -'), false, 'undefined Fees dual-number subline must be removed');
    assert.ok(src.includes('SALES_LOG_COPY.feesLabel'));
    assert.ok(src.includes('SALES_LOG_COPY.feesTotalLabel'));
    assert.ok(src.includes('role="tablist"'));
    assert.ok(src.includes('data-testid="sales-tab-header"'));
    assert.ok(src.includes('role="menu"'));
    assert.ok(src.includes('role="menuitem"'));
    assert.ok(src.includes('aria-label={`Edit sale details for'));
    assert.ok(src.includes('aria-label={`Delete sale and revert'));
    assert.equal(src.includes('target="_blank"'), false, 'zero new browser tabs for in-app actions');
  });

  it('uses calm non-error styling for permission notices across all 4 Operations tabs', () => {
    const files = [
      'src/components/operations/ShippingQueueTab.jsx',
      'src/components/operations/ReturnsCasesTab.jsx',
      'src/components/operations/FeesPayoutsTab.jsx',
      'src/components/operations/OffersWatchlistTab.jsx'
    ];
    for (const rel of files) {
      const src = readRel(rel);
      for (const phrase of ['Available after updating eBay permissions', 'PERMISSION_REQUIRED_COPY']) {
        let idx = src.indexOf(phrase);
        while (idx !== -1) {
          const preceding = src.slice(Math.max(0, idx - 400), idx);
          assert.equal(
            preceding.includes('bg-red-'),
            false,
            `${rel}: permission notice near "${phrase}" must not use bg-red-`
          );
          idx = src.indexOf(phrase, idx + phrase.length);
        }
      }
    }
  });

  it('collapses Expired & Closed offers behind CollapsibleSection while keeping Watch & history text', () => {
    const src = readRel('src/components/operations/OffersWatchlistTab.jsx');
    assert.ok(src.includes('CollapsibleSection'));
    assert.ok(src.includes('offers-expired-closed'));
    assert.ok(src.includes('Expired & Closed ('));
    assert.ok(src.includes('defaultOpen={false}'));
    assert.equal(src.includes('showAllHistory'), false, 'slice toggle must be replaced by CollapsibleSection');
    assert.ok(src.includes('Watch &amp; history'));
  });

  it('collapses GlobalActivityPanel by default with 15-row Show more pagination', () => {
    const src = readRel('src/components/sync/GlobalActivityPanel.jsx');
    assert.ok(src.includes('PAGE_SIZE = 15'));
    assert.ok(src.includes('activity-log-show-more'));
    assert.ok(src.includes('defaultOpen={false}'));
    assert.ok(src.includes('settings-activity-log'));
  });

  it('wires Settings Fees save bar, Import Danger Zone with ConfirmModal, and synced density control', () => {
    const src = readRel('src/components/SettingsView.jsx');
    assert.ok(src.includes('settings-fees-save-bar'));
    assert.ok(src.includes('settings-import-danger-zone'));
    assert.ok(src.includes('Open spreadsheet importer?'));
    assert.ok(src.includes('settings-density-control'));
    assert.ok(src.includes('setDensity'));
    assert.ok(src.includes('outpost-settings-updated'));
  });

  it('keeps zero em dashes across all T4 files', () => {
    const files = [
      'src/utils/userSettings.js',
      'src/utils/plainEnglishCopy.js',
      'src/components/SalesLogView.jsx',
      'src/components/operations/ShippingQueueTab.jsx',
      'src/components/operations/ReturnsCasesTab.jsx',
      'src/components/operations/FeesPayoutsTab.jsx',
      'src/components/operations/OffersWatchlistTab.jsx',
      'src/components/sync/GlobalActivityPanel.jsx',
      'src/components/SettingsView.jsx',
      'tests/outpost-ui-redesign-t4.test.js'
    ];
    for (const rel of files) {
      const text = readRel(rel);
      assert.equal(text.includes('\u2014'), false, `${rel} must not contain em dashes`);
    }
  });
});
