/**
 * scripts/lint-outpost.mjs - Zero-dependency lint gate for Outpost Tracker.
 * Checks:
 *   1. JS syntax (`node --check`) on all .js/.mjs files under functions/, scripts/, src/worker.js, tests/
 *   2. Repo-wide literal em-dash (U+2014) scan across .js/.jsx/.mjs/.md under src/, functions/, scripts/, docs/
 *      (allows escaped \u2014 in regexes/strings)
 *   3. Plaintext secret/credential copy guard in src/ and functions/ (VScout unlock password, hardcoded Bearer/MUSE_API_KEY literals)
 *   4. D1 INSERT OR REPLACE INTO outpost_sync_settings guard in functions/ (require differential ON CONFLICT DO UPDATE)
 *   5. Attention title guard in functions/utils/attentionEngine.js (forbid "Priced at" interpolating item_landed)
 *   6. JSX missing-space copy guard in src/ .jsx files (forbid }items / }item without intervening space)
 *   7. Static D1 SQL interpolation guard in functions/ (flags unallowlisted prepare(`...${...}`))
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

export function checkEmDash(text, rel = '<fixture>') {
  const errs = [];
  if (text.includes('\u2014')) {
    errs.push(`[em-dash] ${rel}: contains forbidden literal em dash (U+2014)`);
  }
  return errs;
}

export function checkOutpostSyncSettingsUpsert(text, rel = '<fixture>') {
  const errs = [];
  if (/INSERT\s+OR\s+REPLACE\s+INTO\s+outpost_sync_settings\b/i.test(text)) {
    errs.push(`[d1-upsert] ${rel}: uses INSERT OR REPLACE INTO outpost_sync_settings; use differential ON CONFLICT DO UPDATE`);
  }
  return errs;
}

export function checkSecretLiterals(text, rel = '<fixture>', { checkHardcodedTokens = true } = {}) {
  const errs = [];
  if (/password\s+Outpost\b/i.test(text)) {
    errs.push(`[secret-copy] ${rel}: contains plaintext VScout unlock password`);
  }
  if (checkHardcodedTokens) {
    if (/Bearer\s+[A-Za-z0-9._-]{16,}/.test(text)) {
      errs.push(`[secret-copy] ${rel}: contains hardcoded Bearer token literal`);
    }
    if (/\bMUSE_API_KEY\s*[:=]\s*['"`][^'"`]+['"`]/.test(text)) {
      errs.push(`[secret-copy] ${rel}: contains hardcoded MUSE_API_KEY literal`);
    }
  }
  return errs;
}

export function checkAttentionPricedAtTitle(text, rel = 'functions/utils/attentionEngine.js') {
  const errs = [];
  if (/Priced at[^\r\n]*\$\{[^}]*\bitem_landed\b[^}]*\}/i.test(text)) {
    errs.push(`[attention-title] ${rel}: "Priced at" title interpolates item_landed instead of canonical list price`);
  }
  return errs;
}

export function checkJsxMissingSpaceCopy(text, rel = '<fixture>') {
  const errs = [];
  if (/\}(?:items|item)\b/.test(text)) {
    errs.push(`[jsx-copy-space] ${rel}: missing space between JSX expression and item/items`);
  }
  return errs;
}

export function checkMarketplaceInsightsRestriction(text, rel = '<fixture>') {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (norm === 'functions/utils/ebayInsightsGuard.js') return [];
  const errs = [];
  // Strip single-line and block comments so documentation notes do not false-positive
  const codeOnly = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const fetchTokenRe = /marketplace_insights|buy\.marketplace\.insights|sell\.marketplace\.insights/i;
  if (fetchTokenRe.test(codeOnly)) {
    // Allow purely descriptive response JSON keys / comparison values in pricing.js while blocking URLs/scopes/fetches
    const forbiddenRe = /(?:https?:\/\/|\/buy\/|oauth\/api_scope\/|scope=)[^\s'"`]*?(?:marketplace_insights|buy\.marketplace\.insights|sell\.marketplace\.insights)|(?:buy|sell)\.marketplace\.insights/i;
    if (forbiddenRe.test(codeOnly)) {
      errs.push(`[insights-guard] ${norm}: references Marketplace Insights URL or scope outside functions/utils/ebayInsightsGuard.js`);
    }
  }
  return errs;
}

export function runLint(rootDir = ROOT) {
  const errors = [];

  // 1. Syntax check via node --check
  const syntaxTargets = [
    ...walkFiles(path.join(rootDir, 'functions'), ['.js', '.mjs']),
    ...walkFiles(path.join(rootDir, 'scripts'), ['.js', '.mjs']),
    ...walkFiles(path.join(rootDir, 'tests'), ['.js', '.mjs']),
    path.join(rootDir, 'src', 'worker.js')
  ].filter(f => fs.existsSync(f));

  for (const file of syntaxTargets) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (e) {
      const rel = path.relative(rootDir, file).replace(/\\/g, '/');
      errors.push(`[syntax] ${rel}: ${(e.stderr?.toString() || e.message).trim().split('\n')[0]}`);
    }
  }

  // 2. Repo-wide literal em-dash (U+2014) scan
  const emDashTargets = [
    ...walkFiles(path.join(rootDir, 'src'), ['.js', '.jsx', '.mjs', '.md']),
    ...walkFiles(path.join(rootDir, 'functions'), ['.js', '.jsx', '.mjs', '.md']),
    ...walkFiles(path.join(rootDir, 'scripts'), ['.js', '.jsx', '.mjs', '.md']),
    ...walkFiles(path.join(rootDir, 'docs'), ['.js', '.jsx', '.mjs', '.md'])
  ];

  for (const file of emDashTargets) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkEmDash(text, rel));
  }

  // 3. Plaintext secret/credential copy guard across src/ (hardcoded tokens + VScout password) and functions/ (VScout password)
  const srcSecretTargets = walkFiles(path.join(rootDir, 'src'), ['.js', '.jsx', '.mjs']);
  for (const file of srcSecretTargets) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkSecretLiterals(text, rel, { checkHardcodedTokens: true }));
  }

  const fnFiles = walkFiles(path.join(rootDir, 'functions'), ['.js', '.mjs']);
  for (const file of fnFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkSecretLiterals(text, rel, { checkHardcodedTokens: false }));
    // 4. D1 INSERT OR REPLACE INTO outpost_sync_settings guard
    errors.push(...checkOutpostSyncSettingsUpsert(text, rel));
  }

  // 5. Attention title guard in functions/utils/attentionEngine.js
  const attentionFile = path.join(rootDir, 'functions', 'utils', 'attentionEngine.js');
  if (fs.existsSync(attentionFile)) {
    const text = fs.readFileSync(attentionFile, 'utf8');
    errors.push(...checkAttentionPricedAtTitle(text, 'functions/utils/attentionEngine.js'));
  }

  // 6. JSX missing-space copy guard in src/**/*.jsx
  const jsxFiles = walkFiles(path.join(rootDir, 'src'), ['.jsx']);
  for (const file of jsxFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkJsxMissingSpaceCopy(text, rel));
  }

  // 6b. Marketplace Insights URL/scope guard outside functions/utils/ebayInsightsGuard.js
  const insightsTargets = [
    ...walkFiles(path.join(rootDir, 'functions'), ['.js', '.mjs']),
    ...walkFiles(path.join(rootDir, 'src'), ['.js', '.jsx', '.mjs']),
    ...walkFiles(path.join(rootDir, 'scripts'), ['.js', '.mjs'])
  ];
  for (const file of insightsTargets) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    if (rel === 'scripts/lint-outpost.mjs') continue;
    const text = fs.readFileSync(file, 'utf8');
    errors.push(...checkMarketplaceInsightsRestriction(text, rel));
  }

  // 6c. Legacy listing-surface label guard (ported from deleted listing-workspace-tranche1.test.js)
  const legacyLabelFiles = [
    'src/components/edit/EditTabListing.jsx',
    'src/components/InventoryHubView.jsx',
    'src/components/edit/EditModalFooter.jsx',
    'src/components/inventory/InventoryGridRow.jsx',
    'src/components/edit/EditTabDetails.jsx',
    'src/utils/completenessFixMap.js'
  ];
  const forbiddenLegacyLabels = [
    'Generate listing copy',
    'Open Listing Builder',
    'Edit in Listing Builder',
    'Multi-Channel Listing Creator'
  ];
  for (const rel of legacyLabelFiles) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const label of forbiddenLegacyLabels) {
      if (text.includes(label)) {
        errors.push(`[legacy-label] ${rel}: contains removed label "${label}"`);
      }
    }
  }

  // 7. Static D1 SQL interpolation guard on functions/
  // Allows static placeholder builders like `IN (${ids.map(() => '?').join(',')})`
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
          const rel = path.relative(rootDir, file).replace(/\\/g, '/');
          errors.push(`[d1-sql] ${rel}: interpolated expression \${${expr}} inside prepare()`);
        }
      }
    }
  }

  return { errors, syntaxCount: syntaxTargets.length, emDashCount: emDashTargets.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { errors, syntaxCount, emDashCount } = runLint(ROOT);
  if (errors.length > 0) {
    console.error(`Lint failed with ${errors.length} error(s):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`Lint PASS: ${syntaxCount} files syntax-checked, ${emDashCount} files em-dash scanned, 0 errors.`);
}
