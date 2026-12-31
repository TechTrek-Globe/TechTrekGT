import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkEmDash,
  checkOutpostSyncSettingsUpsert,
  checkSecretLiterals,
  checkAttentionPricedAtTitle,
  checkJsxMissingSpaceCopy,
  checkZeroTradingTokens,
  checkSyncIntervalGuard,
  checkTokenList,
  checkStaticWiring,
  checkTailwindBrandPalette,
  checkCssBrandVariables,
  checkGrepOnlyTestFile,
  checkUnusedNamedImports
} from '../scripts/lint-outpost.mjs';

describe('scripts/lint-outpost.mjs promoted static checks', () => {
  it('Rule 1: flags literal U+2014 and allows escaped \\u2014', () => {
    const failing = 'const note = "bad \u2014 dash";';
    const clean = 'const re = /[-\\u2014:]+/; const note = "good - dash";';
    assert.equal(checkEmDash(failing, 'src/bad.js').length, 1);
    assert.match(checkEmDash(failing, 'src/bad.js')[0], /\[em-dash\]/);
    assert.equal(checkEmDash(clean, 'src/good.js').length, 0);
  });

  it('Rule 2: flags INSERT OR REPLACE INTO outpost_sync_settings and allows ON CONFLICT DO UPDATE', () => {
    const failing = 'env.DB.prepare("INSERT OR REPLACE INTO outpost_sync_settings (user_id) VALUES (?)")';
    const clean = 'env.DB.prepare("INSERT INTO outpost_sync_settings (user_id) VALUES (?) ON CONFLICT(user_id) DO UPDATE SET ebay_auto_sync = excluded.ebay_auto_sync")';
    assert.equal(checkOutpostSyncSettingsUpsert(failing, 'functions/api/sync/settings.js').length, 1);
    assert.match(checkOutpostSyncSettingsUpsert(failing, 'functions/api/sync/settings.js')[0], /\[d1-upsert\]/);
    assert.equal(checkOutpostSyncSettingsUpsert(clean, 'functions/api/sync/settings.js').length, 0);
  });

  it('Rule 3: flags plaintext VScout password and hardcoded Bearer / MUSE_API_KEY literals', () => {
    assert.equal(checkSecretLiterals('Enter password Outpost to unlock', 'src/Settings.jsx').length, 1);
    assert.equal(checkSecretLiterals('const hdr = "Bearer abcdefghijklmnopqrstuvwxyz1234";', 'src/api.js').length, 1);
    assert.equal(checkSecretLiterals('const MUSE_API_KEY = "sk-test-secret-12345";', 'src/api.js').length, 1);

    const clean = 'const museApiKey = (env.MUSE_API_KEY || "").trim(); const ok = authHeader.startsWith("Bearer ");';
    assert.equal(checkSecretLiterals(clean, 'src/worker.js').length, 0);
  });

  it('Rule 4: flags "Priced at" title interpolating item_landed and allows canonical price', () => {
    const failing = 'title: `${row.sku}: Priced at $${Number(row.item_landed || 0).toFixed(2)}`';
    const clean = 'title: `${row.sku}: Priced at $${Number(row.price || 0).toFixed(2)}`';
    assert.equal(checkAttentionPricedAtTitle(failing).length, 1);
    assert.match(checkAttentionPricedAtTitle(failing)[0], /\[attention-title\]/);
    assert.equal(checkAttentionPricedAtTitle(clean).length, 0);
  });

  it('Rule 5: flags JSX missing space before item/items and allows spaced copy', () => {
    const failingPlural = '<span>{count}items</span>';
    const failingSingular = '<span>{count}item</span>';
    const clean = '<span>{count} {count === 1 ? "item" : "items"}</span>';
    assert.equal(checkJsxMissingSpaceCopy(failingPlural, 'src/View.jsx').length, 1);
    assert.equal(checkJsxMissingSpaceCopy(failingSingular, 'src/View.jsx').length, 1);
    assert.equal(checkJsxMissingSpaceCopy(clean, 'src/View.jsx').length, 0);
  });

  it('Rule 6: flags retired Trading API XML tokens and allows REST-only inventory calls', () => {
    const failing = 'const url = `${base}/sell/inventory/v1/offer?sku=${sku}`; const t = "ReviseFixedPriceItem";';
    const clean = 'const url = `${base}/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}&limit=10`;';
    assert.equal(checkZeroTradingTokens(failing, 'functions/api/ebay/tokenHelper.js').length, 1);
    assert.match(checkZeroTradingTokens(failing, 'functions/api/ebay/tokenHelper.js')[0], /\[zero-trading\]/);
    assert.equal(checkZeroTradingTokens(clean, 'functions/api/ebay/tokenHelper.js').length, 0);
  });

  it('Rule 7: flags hardcoded 55 sync interval and forbidden interval literals, allows bound interval', () => {
    const failing = 'const interval = 55;';
    const failingLiteral = '<input value={55} />';
    const clean = 'value={syncSettings?.ebay_sync_interval_m ?? 30}';
    assert.equal(checkSyncIntervalGuard(failing, 'src/components/SettingsView.jsx').length, 1);
    assert.match(checkSyncIntervalGuard(failing, 'src/components/SettingsView.jsx')[0], /\[sync-interval\]/);
    assert.equal(
      checkSyncIntervalGuard(failingLiteral, 'src/components/SettingsView.jsx', { forbiddenLiterals: ['value={55}'] }).length,
      1
    );
    assert.equal(
      checkSyncIntervalGuard(clean, 'src/components/SettingsView.jsx', { forbiddenLiterals: ['value={55}', 'value={ 55 }'] }).length,
      0
    );
  });

  it('Rule 8: flags missing command palette wiring tokens and allows complete wiring', () => {
    const cleanPalette = [
      'export function CommandPalette({ isOpen }) {',
      '  <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-md">',
      '    <div role="dialog" aria-modal="true">',
      "  if (e.key === 'Escape') closePalette();",
      "  if (e.key === 'ArrowDown') setSelectedIndex(next);",
      "  if (e.key === 'ArrowUp') setSelectedIndex(prev);",
      "  if (e.key === 'Enter') onSelect(item);",
      '  inputRef.current?.focus();',
      '  <span>Searching inventory SKUs...</span>',
      '  <p>No results found</p>'
    ].join('\n');
    assert.equal(checkStaticWiring(cleanPalette, 'src/components/ui/CommandPalette.jsx').length, 0);
    assert.match(
      checkStaticWiring(cleanPalette.replace('aria-modal="true"', ''), 'src/components/ui/CommandPalette.jsx')[0],
      /\[command-palette\].*aria-modal/
    );

    const cleanLayout = [
      "    if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) e.preventDefault();",
      "    window.addEventListener('keydown', handleKeyDown);",
      '    <button id="sidebar-command-palette-btn" />',
      '    <button id="mobile-command-palette-btn" />',
      '    <CommandPalette isOpen={commandPaletteOpen} />'
    ].join('\n');
    assert.equal(checkStaticWiring(cleanLayout, 'src/components/AppLayout.jsx').length, 0);
    assert.match(
      checkStaticWiring(cleanLayout.replace("(e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')", "(e.key === 'k')"), 'src/components/AppLayout.jsx')[0],
      /\[command-palette\].*metaKey/
    );

    assert.match(
      checkStaticWiring('const offers = await fetch(url);', 'functions/api/items/enriched.js')[0],
      /\[command-palette\].*checkRateLimit/
    );
    assert.equal(checkStaticWiring('anything', 'src/unlisted.js').length, 0);
    assert.equal(checkTokenList('alpha', 'fixture', { tag: 't', required: ['alpha'], forbidden: ['beta'] }).length, 0);
    assert.equal(checkTokenList('beta', 'fixture', { tag: 't', required: ['alpha'], forbidden: ['beta'] }).length, 2);
  });

  it('Rule 9: flags static hex or missing shade mapping in tailwind brand palette and allows rgb(var()) tokens', () => {
    const shades = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900'];
    const cleanConfig = ['brand: {', ...shades.map(s => `  ${s}: 'rgb(var(--color-brand-${s}) / <alpha-value>)',`), '}'].join('\n');
    assert.equal(checkTailwindBrandPalette(cleanConfig, 'tailwind.config.js').length, 0);
    assert.match(
      checkTailwindBrandPalette(cleanConfig.replace("50: 'rgb(var(--color-brand-50) / <alpha-value>)',", "50: '#fffbeb',"), 'tailwind.config.js')[0],
      /\[brand-tokens\].*static hex colors/
    );
    assert.match(
      checkTailwindBrandPalette(cleanConfig.replace("  900: 'rgb(var(--color-brand-900) / <alpha-value>)',\n", ''), 'tailwind.config.js')[0],
      /\[brand-tokens\].*brand shade 900/
    );
    assert.match(
      checkTailwindBrandPalette('colors: { slate: {} },', 'tailwind.config.js')[0],
      /\[brand-tokens\].*missing brand color palette/
    );
  });

  it('Rule 10: flags missing brand CSS variables or hardcoded utility colors and allows variable-backed utilities', () => {
    const cleanCss = [
      ':root {',
      '  --color-brand-50: 255 251 235;',
      '  --color-brand-100: 254 243 199;',
      '  --color-brand-200: 253 230 138;',
      '  --color-brand-300: 252 211 77;',
      '  --color-brand-400: 251 191 36;',
      '  --color-brand-500: 245 158 11;',
      '  --color-brand-600: 217 119 6;',
      '  --color-brand-700: 180 83 9;',
      '  --color-brand-800: 146 64 14;',
      '  --color-brand-900: 120 53 15;',
      '}',
      '.glow-amber { box-shadow: 0 0 20px rgb(var(--color-brand-500) / 0.18); }',
      '.text-gradient-amber { background: rgb(var(--color-brand-300)); }',
      '::-webkit-scrollbar-thumb { background: rgb(var(--color-brand-500) / 0.4); }'
    ].join('\n');
    assert.equal(checkCssBrandVariables(cleanCss, 'src/index.css').length, 0);
    assert.match(
      checkCssBrandVariables(cleanCss.replace('  --color-brand-700: 180 83 9;\n', ''), 'src/index.css')[0],
      /\[brand-tokens\].*--color-brand-700/
    );
    assert.match(
      checkCssBrandVariables(cleanCss.replace('rgb(var(--color-brand-300))', '#fcd34d'), 'src/index.css')[0],
      /\[brand-tokens\].*utility class must reference rgb\(var\(--color-brand-300\)\)/
    );
    assert.match(
      checkCssBrandVariables(cleanCss.replace(':root {', 'html {'), 'src/index.css')[0],
      /\[brand-tokens\].*:root block/
    );
  });

  it('Rule 11: flags missing AuthPage useEffect import and TaxReportModal Blob CSV export', () => {
    assert.equal(checkStaticWiring("import React, { useState, useEffect } from 'react';", 'src/components/AuthPage.jsx').length, 0);
    assert.match(
      checkStaticWiring("import React, { useState } from 'react';", 'src/components/AuthPage.jsx')[0],
      /\[client-import\].*useEffect/
    );

    const cleanTax = "const blob = new Blob([csvContent], { type: 'text/csv' });\nconst url = URL.createObjectURL(blob);";
    assert.equal(checkStaticWiring(cleanTax, 'src/components/TaxReportModal.jsx').length, 0);
    const dataUriErrs = checkStaticWiring(
      cleanTax + '\nconst href = "data:text/csv;charset=utf-8," + csvContent;',
      'src/components/TaxReportModal.jsx'
    );
    assert.equal(dataUriErrs.length, 1);
    assert.match(dataUriErrs[0], /\[csv-export\].*data:text\/csv/);
  });

  it('Rule 12: flags pure fs.readFileSync grep-only test files and allows behavioral, AST, SSR, and doc-reader tests', () => {
    const grepOnly = [
      "import { it } from 'node:test';",
      "import fs from 'node:fs';",
      "it('has token', () => {",
      "  const src = fs.readFileSync('src/components/Foo.jsx', 'utf8');",
      "  if (!src.includes('bar')) throw new Error('missing');",
      '});'
    ].join('\n');
    const grepErrs = checkGrepOnlyTestFile(grepOnly, 'tests/foo.test.js');
    assert.equal(grepErrs.length, 1);
    assert.match(grepErrs[0], /\[grep-only-test\].*fs\.readFileSync/);

    const behavioral = "import { foo } from '../src/utils/foo.js';\nimport fs from 'node:fs';\nfs.readFileSync('src/index.css', 'utf8');\nfoo();";
    assert.equal(checkGrepOnlyTestFile(behavioral, 'tests/foo.test.js').length, 0);

    const astBased = "import { parse } from '@babel/parser';\nimport fs from 'node:fs';\nfs.readFileSync('src/App.jsx', 'utf8');";
    assert.equal(checkGrepOnlyTestFile(astBased, 'tests/foo.test.js').length, 0);

    const ssrBased = "import { createServer } from 'vite';\nimport fs from 'node:fs';\nfs.readFileSync('src/App.jsx', 'utf8');\ncreateServer();";
    assert.equal(checkGrepOnlyTestFile(ssrBased, 'tests/foo.test.js').length, 0);

    const distReader = "import fs from 'node:fs';\nfs.readFileSync('dist/client/index.html', 'utf8');";
    assert.equal(checkGrepOnlyTestFile(distReader, 'tests/foo.test.js').length, 0);

    const docOnly = "import fs from 'node:fs';\nfs.readFileSync('docs/v1-api-reference.md', 'utf8');";
    assert.equal(checkGrepOnlyTestFile(docOnly, 'tests/foo.test.js').length, 0);

    const lintScript = "import fs from 'node:fs';\nfs.readFileSync('src/components/Foo.jsx', 'utf8');";
    assert.equal(checkGrepOnlyTestFile(lintScript, 'scripts/lint-outpost.mjs').length, 0);
  });

  it('Rule 13: flags unused named imports in tests/*.test.js and scripts/*.mjs and allows used, aliased, dynamic, and out-of-scope files', () => {
    const unusedNamed = [
      "import { describe, it } from 'node:test';",
      "import { alpha, beta } from '../src/utils/foo.js';",
      "describe('suite', () => { it('uses alpha only', () => { alpha(); }); });"
    ].join('\n');
    const unusedErrs = checkUnusedNamedImports(unusedNamed, 'tests/foo.test.js');
    assert.equal(unusedErrs.length, 1);
    assert.match(unusedErrs[0], /\[unused-import\].*beta/);

    const multilineUnused = [
      'import {',
      '  parseRows,',
      '  formatIsoDate,',
      '  onRequestGet as onAnalyticsGet',
      "} from '../functions/api/ebay/analytics.js';",
      'parseRows(); onAnalyticsGet();'
    ].join('\n');
    const multilineErrs = checkUnusedNamedImports(multilineUnused, 'tests/analytics.test.js');
    assert.equal(multilineErrs.length, 1);
    assert.match(multilineErrs[0], /\[unused-import\].*formatIsoDate/);

    const inlineUnused = "import { matchRoute, COMPILED_ROUTES } from '../src/worker.js';\nmatchRoute();";
    assert.match(
      checkUnusedNamedImports(inlineUnused, 'tests/routes.test.js')[0],
      /\[unused-import\].*COMPILED_ROUTES/
    );

    const allUsed = [
      "import { describe, it } from 'node:test';",
      "import { readFileSync } from 'node:fs';",
      "import { onRequestPost as handler } from '../functions/api/thing.js';",
      "describe('suite', () => { it('uses everything', () => { readFileSync('x'); handler(); }); });"
    ].join('\n');
    assert.equal(checkUnusedNamedImports(allUsed, 'tests/thing.test.js').length, 0);

    const dynamicLookup = "import { target } from '../src/utils/foo.js';\nconst name = 'target';\nconst table = { [name]: 1 };";
    assert.equal(checkUnusedNamedImports(dynamicLookup, 'tests/dynamic.test.js').length, 0);

    const spreadUsage = "import { EMPTY_FORM } from '../src/utils/itemFormMapper.js';\nconst initial = { ...EMPTY_FORM, brand: null };";
    assert.equal(checkUnusedNamedImports(spreadUsage, 'tests/form.test.js').length, 0);

    const propertyAccessOnly = "import { ok } from '../functions/utils/guard.js';\nconst good = res.ok && body.ok;";
    const propertyErrs = checkUnusedNamedImports(propertyAccessOnly, 'tests/guard.test.js');
    assert.equal(propertyErrs.length, 1);
    assert.match(propertyErrs[0], /\[unused-import\].*ok from/);

    const defaultAndNamespace = "import fs from 'node:fs';\nimport * as ns from 'node:path';\nfs;";
    assert.equal(checkUnusedNamedImports(defaultAndNamespace, 'tests/namespace.test.js').length, 0);

    const noImports = "import '../src/setup.js';\nconst x = 1;";
    assert.equal(checkUnusedNamedImports(noImports, 'tests/setup.test.js').length, 0);

    const scriptUnused = [
      "import { fileURLToPath } from 'node:url';",
      "import { ROUTE_MANIFEST, UNUSED_CATALOG } from '../src/worker.js';",
      'const here = fileURLToPath(import.meta.url); console.log(here, ROUTE_MANIFEST.length);'
    ].join('\n');
    const scriptErrs = checkUnusedNamedImports(scriptUnused, 'scripts/generate-v1-api-reference.mjs');
    assert.equal(scriptErrs.length, 1);
    assert.match(scriptErrs[0], /\[unused-import\].*UNUSED_CATALOG/);

    const scriptAllUsed = [
      "import fs from 'node:fs';",
      "import { ROUTE_MANIFEST } from '../src/worker.js';",
      "fs.writeFileSync('x', String(ROUTE_MANIFEST.length));"
    ].join('\n');
    assert.equal(checkUnusedNamedImports(scriptAllUsed, 'scripts/generate-v1-api-reference.mjs').length, 0);

    const nonScopeFile = "import { alpha, beta } from '../src/utils/foo.js';\nalpha();";
    assert.equal(checkUnusedNamedImports(nonScopeFile, 'scripts/manage-integrations.js').length, 0);
    assert.equal(checkUnusedNamedImports(nonScopeFile, 'src/utils/foo.js').length, 0);
  });
});
