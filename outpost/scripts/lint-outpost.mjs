/**
 * scripts/lint-outpost.mjs - Zero-dependency lint gate for Outpost Tracker.
 * Checks:
 *   1. JS syntax (`node --check`) on all .js/.mjs files under functions/, scripts/, src/worker.js, tests/
 *   2. Zero em dashes (U+2014) in Tranche 1 touched/active source and test files
 *   3. Zero plaintext VScout unlock password copy in src/ and functions/
 *   4. Static D1 SQL interpolation guard in functions/ (flags unallowlisted prepare(`...${...}`))
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '.wrangler', '.git'].includes(entry.name)) continue;
      out.push(...walkFiles(full, exts));
    } else if (exts.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

const errors = [];

// 1. Syntax check via node --check
const syntaxTargets = [
  ...walkFiles(path.join(ROOT, 'functions'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'tests'), ['.js', '.mjs']),
  path.join(ROOT, 'src', 'worker.js')
].filter(f => fs.existsSync(f));

for (const file of syntaxTargets) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (e) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    errors.push(`[syntax] ${rel}: ${(e.stderr?.toString() || e.message).trim().split('\n')[0]}`);
  }
}

// 2. Zero plaintext VScout unlock password across src/ and functions/
const secretScanTargets = [
  ...walkFiles(path.join(ROOT, 'src'), ['.js', '.jsx', '.mjs']),
  ...walkFiles(path.join(ROOT, 'functions'), ['.js', '.mjs'])
];

for (const file of secretScanTargets) {
  const text = fs.readFileSync(file, 'utf8');
  if (/password\s+Outpost\b/i.test(text)) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    errors.push(`[secret-copy] ${rel}: contains plaintext VScout unlock password`);
  }
}

// 3. Zero em dashes across Tranche 1 source/script/test files
const emDashTargets = [
  path.join(ROOT, 'functions/utils/constants.js'),
  path.join(ROOT, 'functions/utils/ebayConditionPolicy.js'),
  path.join(ROOT, 'functions/utils/syncSnapshot.js'),
  path.join(ROOT, 'functions/utils/syncModel.js'),
  path.join(ROOT, 'functions/utils/syncPreview.js'),
  path.join(ROOT, 'functions/api/ebay/sync-apply.js'),
  path.join(ROOT, 'functions/api/ebay/tokenHelper.js'),
  path.join(ROOT, 'functions/api/ebay/reconcile-inventory.js'),
  path.join(ROOT, 'functions/utils/pricingComps.js'),
  path.join(ROOT, 'functions/utils/auction.js'),
  path.join(ROOT, 'functions/api/comps/index.js'),
  path.join(ROOT, 'functions/utils/attentionEngine.js'),
  path.join(ROOT, 'functions/api/sync/finance.js'),
  path.join(ROOT, 'functions/api/sync/settings.js'),
  path.join(ROOT, 'functions/api/ebay/webhook.js'),
  path.join(ROOT, 'functions/api/ebay/webhook-status.js'),
  path.join(ROOT, 'src/utils/ebayEnrichment.js'),
  path.join(ROOT, 'src/utils/auctionApi.js'),
  path.join(ROOT, 'src/components/sync/SyncDiffModal.jsx'),
  path.join(ROOT, 'src/components/sync/ReconcileQueueModal.jsx'),
  path.join(ROOT, 'src/components/edit/EditTabComps.jsx'),
  path.join(ROOT, 'src/components/EditItemModal.jsx'),
  path.join(ROOT, 'src/components/inventory/PricingCard.jsx'),
  path.join(ROOT, 'src/components/listing/LiveCompsMarginDrawer.jsx'),
  path.join(ROOT, 'src/components/comps/MarketPositionCard.jsx'),
  path.join(ROOT, 'src/components/comps/ReviewPriceChangeModal.jsx'),
  path.join(ROOT, 'src/components/AttentionView.jsx'),
  path.join(ROOT, 'src/components/FinanceSyncModal.jsx'),
  path.join(ROOT, 'src/components/SettingsView.jsx'),
  path.join(ROOT, 'src/components/WebhookStatusCard.jsx'),
  path.join(ROOT, 'scripts/lint-outpost.mjs'),
  path.join(ROOT, 'tests/audit-tranche-1-regressions.test.js'),
  // Tranche 2 touched and newly created files
  path.join(ROOT, 'src/utils/orderFormatting.js'),
  path.join(ROOT, 'src/utils/taxLedgerMath.js'),
  path.join(ROOT, 'src/utils/imageFallback.js'),
  path.join(ROOT, 'src/utils/pricingMetrics.js'),
  path.join(ROOT, 'src/utils/attentionHelpers.js'),
  path.join(ROOT, 'src/utils/formulaPreview.js'),
  path.join(ROOT, 'src/utils/itemFormMapper.js'),
  path.join(ROOT, 'src/components/inventory/InventoryGridRow.jsx'),
  path.join(ROOT, 'src/components/edit/EditTabFinancials.jsx'),
  path.join(ROOT, 'src/components/edit/EditTabPerformance.jsx'),
  path.join(ROOT, 'src/components/edit/EditTabDetails.jsx'),
  path.join(ROOT, 'src/components/edit/EditTabVineScout.jsx'),
  path.join(ROOT, 'src/components/forms/DynamicItemFields.jsx'),
  path.join(ROOT, 'src/components/operations/OffersWatchlistTab.jsx'),
  path.join(ROOT, 'src/components/operations/ShippingQueueTab.jsx'),
  path.join(ROOT, 'src/components/operations/ReturnsCasesTab.jsx'),
  path.join(ROOT, 'src/components/dashboard/MarketAlertsPanel.jsx'),
  path.join(ROOT, 'src/components/DashboardView.jsx'),
  path.join(ROOT, 'src/components/TaxReportModal.jsx'),
  path.join(ROOT, 'src/components/photos/PhotoVerificationPanel.jsx'),
  path.join(ROOT, 'functions/api/ebay/analytics.js'),
  path.join(ROOT, 'functions/utils/ebayOperations.js'),
  path.join(ROOT, 'functions/api/market-alerts.js'),
  path.join(ROOT, 'functions/api/dashboard.js'),
  path.join(ROOT, 'functions/api/reports/tax.js'),
  path.join(ROOT, 'functions/api/items/[id].js'),
  path.join(ROOT, 'tests/audit-tranche-2-regressions.test.js'),
  // Tranche 3 touched and newly created files
  path.join(ROOT, 'src/components/inventory/InventoryCommandBar.jsx'),
  path.join(ROOT, 'src/components/InventoryHubView.jsx'),
  path.join(ROOT, 'src/components/inventory/InventoryMetricsStrip.jsx'),
  path.join(ROOT, 'src/components/inventory/InventoryDataGrid.jsx'),
  path.join(ROOT, 'src/components/inventory/PricingCardGrid.jsx'),
  path.join(ROOT, 'src/components/SalesLogView.jsx'),
  path.join(ROOT, 'src/components/operations/ReturnReconcilePreviewModal.jsx'),
  path.join(ROOT, 'src/utils/userSettings.js'),
  path.join(ROOT, 'tests/audit-tranche-3-regressions.test.js')
].filter(f => fs.existsSync(f));

for (const file of emDashTargets) {
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\u2014')) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    errors.push(`[em-dash] ${rel}: contains forbidden em dash (U+2014)`);
  }
}

// 4. Static D1 SQL interpolation guard on functions/
// Allows static placeholder builders like `IN (${ids.map(() => '?').join(',')})`
const fnFiles = walkFiles(path.join(ROOT, 'functions'), ['.js', '.mjs']);
const prepareTemplateRe = /\.prepare\(\s*`([\s\S]*?)`\s*\)/g;
for (const file of fnFiles) {
  const text = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = prepareTemplateRe.exec(text)) !== null) {
    const sqlBody = m[1];
    if (!sqlBody.includes('${')) continue;
    const exprs = [...sqlBody.matchAll(/\$\{([^}]+)\}/g)].map(x => x[1].trim());
    for (const expr of exprs) {
      const isPlaceholderList = /\?\s*['"]/.test(expr) || /placeholders/i.test(expr) || /map\(\s*\(\)\s*=>\s*['"]\?['"]\s*\)/.test(expr);
      const isStaticClause = /^(statusCase|STATUS_CASE_SQL|whereSql|whereClause|orderClause|setClause|conditions|filters|filterSql|sortClause|effectiveListingStatusSql|inClause|colUpdates|updateClause)/i.test(expr);
      const isSafeStaticConst = /^[A-Z][A-Z0-9_]+$/.test(expr);
      const isTernaryStatic = /^[\w.]+\s*\?\s*['"`][^'"]*['"`]\s*:\s*['"`][^'"]*['"`]$/.test(expr);
      if (!isPlaceholderList && !isStaticClause && !isSafeStaticConst && !isTernaryStatic) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        errors.push(`[d1-sql] ${rel}: interpolated expression \${${expr}} inside prepare()`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`Lint failed with ${errors.length} error(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`Lint PASS: ${syntaxTargets.length} files syntax-checked, 0 errors.`);
