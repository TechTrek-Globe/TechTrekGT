/**
 * scripts/lint-outpost.mjs - Zero-dependency lint gate for Outpost Tracker.
 * Promoted static rules (canonical numbering, mirrored 1:1 by the Rule labels in tests/lint-outpost.test.js):
 *   1. Repo-wide literal em-dash (U+2014) scan across .js/.jsx/.mjs/.md under src/, functions/, scripts/, docs/
 *      (allows escaped \u2014 in regexes/strings)
 *   2. D1 INSERT OR REPLACE INTO outpost_sync_settings guard in functions/ (require differential ON CONFLICT DO UPDATE)
 *   3. Plaintext secret/credential copy guard in src/ and functions/ (VScout unlock password, hardcoded Bearer/MUSE_API_KEY literals)
 *   4. Attention title guard in functions/utils/attentionEngine.js (forbid "Priced at" interpolating item_landed)
 *   5. JSX missing-space copy guard in src/ .jsx files (forbid }items / }item without intervening space)
 *   6. Zero-Trading guard: retired Trading API XML tokens, wrangler var, migrate-listings route auth, sku-parameterized getOffers
 *   7. Sync interval binding guard: default 30 in sync settings, no hardcoded 55 in settings/banner/interval inputs
 *   8. Command palette wiring guard: CommandPalette exports, aria modal attributes, key nav, Cmd/Ctrl+K shortcut, enriched search rate limit
 *   9. Brand theme token guard: no static hex in tailwind brand palette, rgb(var(--color-brand-*)) mapping
 *  10. Brand CSS variable guard: :root brand variables and variable-backed utilities in src/index.css
 *  11. Client static wiring guard: AuthPage explicit useEffect import, TaxReportModal Blob URL CSV export (no data:text/csv)
 *  12. Grep-only test guard: no tests/*.test.js file may be a pure fs.readFileSync grep-only guard
 *  13. Unused named import guard: no tests/*.test.js file and no scripts/*.mjs file may carry an unused named import
 *
 * Additional unnumbered guards executed in the same run:
 *  - JS syntax (`node --check`) on all .js/.mjs files under functions/, scripts/, src/worker.js, tests/
 *  - Static D1 SQL interpolation guard in functions/ (flags unallowlisted prepare(`...${...}`))
 *  - Marketplace Insights URL/scope guard outside functions/utils/ebayInsightsGuard.js
 *  - Legacy listing-surface label guard, listing/modal/condition-policy static wiring guards, worker route/config guards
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

const ZERO_TRADING_FORBIDDEN_TOKENS = [
  'ws/api.dll',
  'X-EBAY-API',
  'RequesterCredentials',
  'eBayAuthToken',
  'GetMyeBaySelling',
  'GetItemRequest',
  'ReviseFixedPriceItem',
  'ReviseItem',
  'AddFixedPriceItem',
  'GeteBayDetails',
  'GetSuggestedCategories',
  'extractXmlTag',
  'xmlEscape',
  'normalizeTradingTitle',
  'buildEbayItemSpecificsXml',
  'extractTradingApiError',
  'discoverTradingFlatShippingService',
  'updateEbayListingSkuViaTrading',
  'updateEbayListingPriceViaTrading',
  'reviseEbayListingViaTrading',
  'createEbayListingViaTrading',
  'mergeLegacyTradingActiveListings',
  'isEbayTradingReadFallbackEnabled',
  'EBAY_TRADING_READ_FALLBACK',
  'trading_xml',
  'stampLegacyEbayListingSku',
  'backfillLegacyListingSku'
];

export function checkZeroTradingTokens(text, rel = '<fixture>') {
  const errs = [];
  for (const token of ZERO_TRADING_FORBIDDEN_TOKENS) {
    if (text.includes(token)) {
      errs.push(`[zero-trading] ${rel}: contains retired Trading API token ${token}`);
    }
  }
  return errs;
}

export function checkSyncIntervalGuard(text, rel = '<fixture>', { forbiddenLiterals = [] } = {}) {
  const errs = [];
  const hardcoded = text.match(/(?:value|interval|default|:=|=)\s*=?\s*55\b/);
  if (hardcoded) {
    errs.push(`[sync-interval] ${rel}: hardcoded interval 55 ("${hardcoded[0].trim()}"); bind to ebay_sync_interval_m with fallback 30`);
  }
  for (const literal of forbiddenLiterals) {
    if (text.includes(literal)) {
      errs.push(`[sync-interval] ${rel}: must not contain hardcoded literal ${literal}`);
    }
  }
  return errs;
}

export function checkTokenList(text, rel = '<fixture>', { tag = 'static', required = [], forbidden = [] } = {}) {
  const errs = [];
  for (const item of required) {
    const present = item instanceof RegExp ? item.test(text) : text.includes(item);
    if (!present) {
      errs.push(`[${tag}] ${rel}: missing required token ${item instanceof RegExp ? String(item) : item}`);
    }
  }
  for (const item of forbidden) {
    const hit = item instanceof RegExp ? item.test(text) : text.includes(item);
    if (hit) {
      errs.push(`[${tag}] ${rel}: must not contain ${item instanceof RegExp ? String(item) : item}`);
    }
  }
  return errs;
}

const STATIC_WIRING_RULES = [
  {
    rel: 'src/components/ui/CommandPalette.jsx',
    tag: 'command-palette',
    required: [
      'export function CommandPalette(',
      'role="dialog"',
      'aria-modal="true"',
      'Escape',
      'backdrop-blur',
      /inputRef\.current\??\.focus\(\)/,
      'ArrowDown',
      'ArrowUp',
      'Enter',
      'Searching inventory SKUs',
      'No results found'
    ]
  },
  {
    rel: 'src/context/CommandPaletteContext.jsx',
    tag: 'command-palette',
    required: ['export function CommandPaletteProvider(', 'export function useCommandPalette(']
  },
  {
    rel: 'src/App.jsx',
    tag: 'command-palette',
    required: ['CommandPaletteProvider', '<CommandPaletteProvider>']
  },
  {
    rel: 'src/components/AppLayout.jsx',
    tag: 'command-palette',
    required: [
      "addEventListener('keydown'",
      /\(e\.metaKey \|\| e\.ctrlKey\)\s*&&\s*\(e\.key === ['"]k['"]/,
      '<CommandPalette',
      'sidebar-command-palette-btn',
      'mobile-command-palette-btn'
    ]
  },
  {
    rel: 'functions/api/items/enriched.js',
    tag: 'command-palette',
    required: ['checkRateLimit', 'items-search:']
  },
  {
    rel: 'src/components/AuthPage.jsx',
    tag: 'client-import',
    required: [/import\s+(?:React,\s*)?\{[^}]*\buseEffect\b[^}]*\}\s*from\s*['"]react['"]/]
  },
  {
    rel: 'src/components/TaxReportModal.jsx',
    tag: 'csv-export',
    required: ['new Blob([', 'URL.createObjectURL(blob)'],
    forbidden: ['data:text/csv']
  }
];

export function checkStaticWiring(text, rel = '<fixture>') {
  const norm = String(rel).replace(/\\/g, '/');
  const rule = STATIC_WIRING_RULES.find(r => r.rel === norm);
  if (!rule) return [];
  return checkTokenList(text, norm, rule);
}

const BRAND_SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900'];
const BRAND_RGB = {
  50: '255 251 235',
  100: '254 243 199',
  200: '253 230 138',
  300: '252 211 77',
  400: '251 191 36',
  500: '245 158 11',
  600: '217 119 6',
  700: '180 83 9',
  800: '146 64 14',
  900: '120 53 15'
};
const BRAND_VAR_UTILITY_TOKENS = [
  'rgb(var(--color-brand-500) / 0.18)',
  'rgb(var(--color-brand-300))',
  'rgb(var(--color-brand-500) / 0.4)'
];

export function checkTailwindBrandPalette(text, rel = 'tailwind.config.js') {
  const errs = [];
  const brandMatch = text.match(/brand:\s*\{([^}]+)\}/s);
  if (!brandMatch) {
    errs.push(`[brand-tokens] ${rel}: missing brand color palette block`);
    return errs;
  }
  if (brandMatch[1].includes('#')) {
    errs.push(`[brand-tokens] ${rel}: brand palette must not hardcode static hex colors`);
  }
  for (const shade of BRAND_SHADES) {
    const pattern = new RegExp(`${shade}:\\s*['"]rgb\\(var\\(--color-brand-${shade}\\)\\s*/\\s*<alpha-value>\\)['"]`);
    if (!pattern.test(text)) {
      errs.push(`[brand-tokens] ${rel}: brand shade ${shade} must map to rgb(var(--color-brand-${shade}) / <alpha-value>)`);
    }
  }
  return errs;
}

export function checkCssBrandVariables(text, rel = 'src/index.css') {
  const errs = [];
  if (!text.includes(':root')) {
    errs.push(`[brand-tokens] ${rel}: must declare a :root block`);
  }
  for (const shade of BRAND_SHADES) {
    const decl = `--color-brand-${shade}: ${BRAND_RGB[shade]};`;
    if (!text.includes(decl)) {
      errs.push(`[brand-tokens] ${rel}: must define ${decl}`);
    }
  }
  for (const token of BRAND_VAR_UTILITY_TOKENS) {
    if (!text.includes(token)) {
      errs.push(`[brand-tokens] ${rel}: utility class must reference ${token}`);
    }
  }
  return errs;
}

export function checkGrepOnlyTestFile(text, rel = '<fixture>') {
  const errs = [];
  const norm = String(rel).replace(/\\/g, '/');
  if (!norm.endsWith('.test.js')) return errs;
  if (!/readFileSync\s*\(/.test(text)) return errs;
  // Only source-text greps are in scope: doc/config-only readers are legitimate static guards
  if (!/['"`][^'"`]*\b(?:src|functions)\//.test(text)) return errs;
  // Behavioral signals: module import, dynamic import, AST walk, Vite SSR, Worker handler, D1, VM, dist read
  const behaviorSignals = [
    /from\s+['"]\.\.\/(?:src|functions)\/|from\s+['"][^'"]*worker\.js['"]/,
    /import\(\s*['"]\.\.\/(?:src|functions)\/|import\(\s*['"][^'"]*worker\.js['"]/,
    /@babel\//,
    /createServer\s*\(/,
    /ssrLoadModule\s*\(/,
    /new Request\s*\(/,
    /DatabaseSync/,
    /node:vm/,
    /runInNewContext/,
    /['"`][^'"`]*\bdist\//
  ];
  if (behaviorSignals.some(re => re.test(text))) return errs;
  errs.push(`[grep-only-test] ${norm}: test only greps source text via fs.readFileSync; assert module behavior or move the guard into scripts/lint-outpost.mjs`);
  return errs;
}

export function checkUnusedNamedImports(text, rel = '<fixture>') {
  const errs = [];
  const norm = String(rel).replace(/\\/g, '/');
  // Scope: tests/*.test.js and scripts/*.mjs. Other source files are out of scope for this guard.
  const isTestFile = norm.endsWith('.test.js');
  const isScriptModule = norm.startsWith('scripts/') && norm.endsWith('.mjs');
  if (!isTestFile && !isScriptModule) return errs;
  // Named bindings only: default and namespace imports are out of scope for this guard
  const importRe = /^[ \t]*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?[ \t]*$/gm;
  const statements = [];
  let m;
  while ((m = importRe.exec(text)) !== null) {
    statements.push({ clause: m[1], spec: m[2], full: m[0] });
  }
  if (statements.length === 0) return errs;
  // Identifiers inside other import clauses are bindings, never references
  let body = text;
  for (const st of statements) body = body.split(st.full).join('');
  for (const st of statements) {
    const braceMatch = st.clause.match(/\{([\s\S]*?)\}/);
    if (!braceMatch) continue;
    for (const part of braceMatch[1].split(',')) {
      const raw = part.trim();
      if (!raw) continue;
      const aliasMatch = raw.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
      const local = aliasMatch ? aliasMatch[2] : raw;
      if (!/^[\w$]+$/.test(local)) continue;
      // Conservative: any textual reference (code, comments, strings, dynamic lookups) counts as usage.
      // Property access (obj.name, obj?.name) is not a reference, but spread (...name) is.
      const usageRe = new RegExp(`(?<![\\w$])${local.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
      let used = false;
      let hit;
      while ((hit = usageRe.exec(body)) !== null) {
        const before = hit.index > 0 ? body[hit.index - 1] : '';
        const beforeTwo = hit.index > 1 ? body[hit.index - 2] : '';
        const isPropertyAccess = before === '.' && beforeTwo !== '.';
        if (!isPropertyAccess) {
          used = true;
          break;
        }
      }
      if (used) continue;
      errs.push(`[unused-import] ${norm}: unused named import ${local} from '${st.spec}'; remove it so unused imports cannot regress`);
    }
  }
  return errs;
}

export function runLint(rootDir = ROOT) {
  const errors = [];

  // Unnumbered guard: syntax check via node --check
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

  // Rule 1: repo-wide literal em-dash (U+2014) scan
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

  // Rule 3: plaintext secret/credential copy guard across src/ (hardcoded tokens + VScout password) and functions/ (VScout password)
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
    // Rule 2: D1 INSERT OR REPLACE INTO outpost_sync_settings guard
    errors.push(...checkOutpostSyncSettingsUpsert(text, rel));
  }

  // Rule 4: attention title guard in functions/utils/attentionEngine.js
  const attentionFile = path.join(rootDir, 'functions', 'utils', 'attentionEngine.js');
  if (fs.existsSync(attentionFile)) {
    const text = fs.readFileSync(attentionFile, 'utf8');
    errors.push(...checkAttentionPricedAtTitle(text, 'functions/utils/attentionEngine.js'));
  }

  // Rule 5: JSX missing-space copy guard in src/**/*.jsx
  const jsxFiles = walkFiles(path.join(rootDir, 'src'), ['.jsx']);
  for (const file of jsxFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkJsxMissingSpaceCopy(text, rel));
  }

  // Unnumbered guard: Marketplace Insights URL/scope guard outside functions/utils/ebayInsightsGuard.js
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

  // Unnumbered guard: legacy listing-surface label guard (ported from deleted listing-workspace-tranche1.test.js)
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

  // Unnumbered guard: listing/modal/condition-policy static wiring guards (ported from Tranche 3 consolidated tests)
  const readIfExists = (rel) => {
    const full = path.join(rootDir, rel);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
  };
  const noAlertFiles = [
    'src/components/edit/EditTabListing.jsx',
    'src/components/listing/CrossChannelSyncBar.jsx',
    'src/components/listing/FacebookListingPanel.jsx',
    'src/components/listing/EbayTitleBuilder.jsx',
    'src/components/listing/ListingPreviewPane.jsx',
    'src/components/listing/PlatformQuickCopyPanels.jsx'
  ];
  for (const rel of noAlertFiles) {
    const text = readIfExists(rel);
    if (text && /\bwindow\.alert\b|\balert\(/.test(text)) {
      errors.push(`[no-alert] ${rel}: must not use window.alert or alert()`);
    }
  }

  const editTabListingText = readIfExists('src/components/edit/EditTabListing.jsx');
  if (editTabListingText) {
    if (!/onRequestPushPreview\(\{[\s\S]*?\bdescription:\s*sanitizedHtml\b/.test(editTabListingText)) {
      errors.push('[desc-push-key] src/components/edit/EditTabListing.jsx: onRequestPushPreview must emit canonical description: sanitizedHtml');
    }
    if (/onRequestPushPreview\(\{[\s\S]*?\bdescription_html:\s*sanitizedHtml\b/.test(editTabListingText)) {
      errors.push('[desc-push-key] src/components/edit/EditTabListing.jsx: onRequestPushPreview must not emit legacy description_html key');
    }
    const requiredListingTokens = [
      'conditionPolicyReqIdRef',
      'fetchEbayCategoryConditions',
      'buildConditionPolicyOptions',
      'matchConditionOption',
      'pickAllowedConditionLabel',
      'condition_policy_allowed',
      'condition_description:',
      'condition_enum:',
      'condition_id:',
      'conditionDescriptorValues',
      'conditionDescriptorInfo',
      'descriptorTouchedRef',
      'conditionDescriptorDefs',
      'condition_descriptors:',
      'condition_descriptor_required_ids:',
      'eBay Condition Details',
      'Use ${suggestedPolicyLabel}',
      '<EbayCategoryPicker',
      '<EbayAspectFields',
      'fetchEbayTaxonomyAspects(',
      'fetchEbayTaxonomySuggest(',
      'aspectTouchedRef.current.add(cleanName)'
    ];
    for (const token of requiredListingTokens) {
      if (!editTabListingText.includes(token)) {
        errors.push(`[condition-policy-wiring] src/components/edit/EditTabListing.jsx: missing required token ${token}`);
      }
    }
    // React #310 guard: hooks must run before early return
    const modalLines = editTabListingText.split(/\r?\n/);
    const earlyReturnIndex = modalLines.findIndex(line => /^ {2}if \(isSold\) \{/.test(line));
    if (earlyReturnIndex !== -1) {
      for (const marker of ['const policyOptions = useMemo(', 'const matchedPolicyOption = useMemo(', 'const conditionDescriptorDefs = useMemo(']) {
        const idx = modalLines.findIndex(line => line.includes(marker));
        if (idx === -1 || idx >= earlyReturnIndex) {
          errors.push(`[react-310] src/components/edit/EditTabListing.jsx: ${marker} must appear before early return`);
        }
      }
    }
  }

  const editItemModalText = readIfExists('src/components/EditItemModal.jsx');
  const editModalHeaderText = readIfExists('src/components/edit/EditModalHeader.jsx');
  if (editItemModalText) {
    if (!/onClick=\{\(e\)\s*=>\s*\{\s*if\s*\(e\.target\s*===\s*e\.currentTarget\)\s*handleClose\(\);\s*\}\}/.test(editItemModalText)) {
      errors.push('[modal-backdrop] src/components/EditItemModal.jsx: backdrop must check e.target === e.currentTarget');
    }
    const asStart = editItemModalText.indexOf('const autoSaveField = useCallback');
    const asEnd = asStart !== -1 ? editItemModalText.indexOf('}, [item, onUpdated])', asStart) : -1;
    if (asStart === -1 || asEnd === -1) {
      errors.push('[autosave-visibility] src/components/EditItemModal.jsx: autoSaveField missing or unstable deps');
    } else {
      const fnBody = editItemModalText.slice(asStart, asEnd);
      const catchIdx = fnBody.indexOf('catch (');
      if (!/setAutoSaveError\(''\)/.test(fnBody) || catchIdx === -1 || !/setAutoSaveError\(/.test(fnBody.slice(catchIdx))) {
        errors.push('[autosave-visibility] src/components/EditItemModal.jsx: autoSaveField must clear and set autoSaveError on catch');
      }
    }
    if (!/autoSaveError=\{autoSaveError\}/.test(editItemModalText)) {
      errors.push('[autosave-visibility] src/components/EditItemModal.jsx: must pass autoSaveError to header');
    }
  }
  if (editModalHeaderText) {
    if (!/autoSaveError/.test(editModalHeaderText)) {
      errors.push('[autosave-visibility] src/components/edit/EditModalHeader.jsx: must accept autoSaveError');
    }
    if (/style=\{\{/.test(editModalHeaderText)) {
      errors.push('[no-inline-style] src/components/edit/EditModalHeader.jsx: inline style={{ prohibited');
    }
  }

  const syncDiffModalText = readIfExists('src/components/sync/SyncDiffModal.jsx');
  if (syncDiffModalText) {
    if (!/role="dialog"[\s\S]{0,200}onClick=\{\(e\)\s*=>\s*e\.stopPropagation\(\)\}/.test(syncDiffModalText)) {
      errors.push('[sync-modal-propagation] src/components/sync/SyncDiffModal.jsx: dialog root must stopPropagation on click');
    }
  }

  const auctionApiText = readIfExists('src/utils/auctionApi.js');
  if (auctionApiText && (!auctionApiText.includes('export const fetchEbayCategoryConditions') || !auctionApiText.includes('/api/ebay/category-conditions?category_id='))) {
    errors.push('[condition-policy-wiring] src/utils/auctionApi.js: must export fetchEbayCategoryConditions against /api/ebay/category-conditions');
  }

  const tokenHelperText = readIfExists('functions/api/ebay/tokenHelper.js');
  if (tokenHelperText && (!tokenHelperText.includes("categoryId = '261328';") || tokenHelperText.includes("categoryId = '213';"))) {
    errors.push('[ebay-leaf-category] functions/api/ebay/tokenHelper.js: trading-card fallback must use leaf category 261328, not 213');
  }

  const workerText = readIfExists('src/worker.js');
  if (workerText && (!workerText.includes("pattern: '/api/ebay/category-conditions'") || !workerText.includes('handler: ebayCategoryConditionsHandler'))) {
    errors.push('[condition-policy-wiring] src/worker.js: must register GET /api/ebay/category-conditions');
  }

  const editFinText = readIfExists('src/components/edit/EditTabFinancials.jsx');
  if (editFinText && (editFinText.includes('conditionDescriptorDefs') || editFinText.includes('createEbayListingApi'))) {
    errors.push('[listing-consolidation] src/components/edit/EditTabFinancials.jsx: must not duplicate descriptor UI or createEbayListingApi');
  }
  const editFooterText = readIfExists('src/components/edit/EditModalFooter.jsx');
  if (editFooterText && (!editFooterText.includes('Save final to Outpost') || editFooterText.includes('Push to eBay') || editFooterText.includes('Open Listing Workspace'))) {
    errors.push('[listing-consolidation] src/components/edit/EditModalFooter.jsx: footer must keep sole Save final to Outpost button');
  }
  const aspectFieldsText = readIfExists('src/components/listing/EbayAspectFields.jsx');
  if (aspectFieldsText && (!aspectFieldsText.includes('isMultiSelectAspect(def)') || !aspectFieldsText.includes('multiple={isMulti}'))) {
    errors.push('[aspect-multiselect] src/components/listing/EbayAspectFields.jsx: multi-select aspects must render multiple={isMulti}');
  }

  // Unnumbered guard (Rules 6 and 7 targets): worker route/config static guards (ported from deleted ebay-phase2d-zero-trading.test.js
  //     and sync-interval-guard.test.js in Tranche 4)
  const zeroTradingTargets = [
    ...walkFiles(path.join(rootDir, 'functions'), ['.js']),
    ...walkFiles(path.join(rootDir, 'src'), ['.js', '.jsx'])
  ];
  for (const file of zeroTradingTargets) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    errors.push(...checkZeroTradingTokens(fs.readFileSync(file, 'utf8'), rel));
  }

  const wranglerRaw = readIfExists('wrangler.jsonc');
  if (wranglerRaw) {
    try {
      const wrangler = JSON.parse(wranglerRaw);
      const vars = wrangler.vars || {};
      if (Object.prototype.hasOwnProperty.call(vars, 'EBAY_TRADING_READ_FALLBACK')) {
        errors.push('[zero-trading] wrangler.jsonc: EBAY_TRADING_READ_FALLBACK var must stay removed');
      }
      if (!vars.ADMIN_EMAIL) {
        errors.push('[zero-trading] wrangler.jsonc: ADMIN_EMAIL var must stay intact');
      }
    } catch (e) {
      errors.push(`[zero-trading] wrangler.jsonc: cannot parse JSON (${e.message})`);
    }
  }

  if (workerText && !/\{\s*method:\s*'POST',\s*pattern:\s*'\/api\/ebay\/migrate-listings',\s*handler:\s*\w+,\s*auth:\s*'session'\s*\}/.test(workerText)) {
    errors.push('[zero-trading] src/worker.js: POST /api/ebay/migrate-listings must stay registered with session auth');
  }

  if (tokenHelperText) {
    if (!tokenHelperText.includes('export async function getInventoryOffersBySku')) {
      errors.push('[zero-trading] functions/api/ebay/tokenHelper.js: getInventoryOffersBySku must remain exported');
    }
    if (!tokenHelperText.includes('/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}')) {
      errors.push('[zero-trading] functions/api/ebay/tokenHelper.js: getOffers must always be called with the sku query parameter');
    }
    if (/\/sell\/inventory\/v1\/offer\?listing_id/.test(tokenHelperText)) {
      errors.push('[zero-trading] functions/api/ebay/tokenHelper.js: getOffers must never pass listing_id');
    }
    if (/\/sell\/inventory\/v1\/offer\?(?!sku=)/.test(tokenHelperText)) {
      errors.push('[zero-trading] functions/api/ebay/tokenHelper.js: getOffers must never use an unparameterized query');
    }
  }

  const migrateListingsText = readIfExists('functions/api/ebay/migrate-listings.js');
  if (migrateListingsText) {
    for (const token of ['Custom Label SKU in eBay Seller Hub', 'Migrated (verified via post-timeout offer lookup)', 'missing_ebay_sku']) {
      if (!migrateListingsText.includes(token)) {
        errors.push(`[zero-trading] functions/api/ebay/migrate-listings.js: missing required token ${token}`);
      }
    }
    if (migrateListingsText.includes('updateEbayListingSkuViaTrading')) {
      errors.push('[zero-trading] functions/api/ebay/migrate-listings.js: must never call the retired Trading SKU backfill');
    }
  }

  const syncIntervalTargets = [
    { rel: 'functions/api/sync/settings.js', forbiddenLiterals: [] },
    { rel: 'src/components/SettingsView.jsx', forbiddenLiterals: ['value={55}', 'value={ 55 }'] },
    { rel: 'src/components/EbayConnectBanner.jsx', forbiddenLiterals: ['55 min', '55min'] }
  ];
  for (const { rel, forbiddenLiterals } of syncIntervalTargets) {
    const text = readIfExists(rel);
    if (text) errors.push(...checkSyncIntervalGuard(text, rel, { forbiddenLiterals }));
  }

  const syncSettingsText = readIfExists('functions/api/sync/settings.js');
  if (syncSettingsText && !syncSettingsText.includes('ebay_sync_interval_m: 30,')) {
    errors.push('[sync-interval] functions/api/sync/settings.js: DEFAULTS must set ebay_sync_interval_m to 30');
  }
  const settingsViewText = readIfExists('src/components/SettingsView.jsx');
  if (settingsViewText && !settingsViewText.includes('value={syncSettings?.ebay_sync_interval_m ?? 30}')) {
    errors.push('[sync-interval] src/components/SettingsView.jsx: interval input must bind to syncSettings?.ebay_sync_interval_m with fallback 30');
  }
  const connectBannerText = readIfExists('src/components/EbayConnectBanner.jsx');
  if (connectBannerText && !connectBannerText.includes('scheduledPullInterval = syncSettings?.ebay_sync_interval_m ?? 30')) {
    errors.push('[sync-interval] src/components/EbayConnectBanner.jsx: scheduledPullInterval must bind to syncSettings?.ebay_sync_interval_m with fallback 30');
  }

  // Rules 8, 9, 10, 11: command palette, brand theme token, brand CSS variable, and client static wiring guards
  //     (ported from deleted high-001-command-palette.test.js, high-002-tailwind-css-variables.test.js,
  //      and the grep-only cases of client-bundle-integrity.test.js)
  const wiringTargets = [
    'src/components/ui/CommandPalette.jsx',
    'src/context/CommandPaletteContext.jsx',
    'src/App.jsx',
    'src/components/AppLayout.jsx',
    'functions/api/items/enriched.js',
    'src/components/AuthPage.jsx',
    'src/components/TaxReportModal.jsx'
  ];
  for (const rel of wiringTargets) {
    const text = readIfExists(rel);
    if (text) errors.push(...checkStaticWiring(text, rel));
  }

  const tailwindConfigText = readIfExists('tailwind.config.js');
  if (tailwindConfigText) {
    errors.push(...checkTailwindBrandPalette(tailwindConfigText, 'tailwind.config.js'));
  }
  const indexCssText = readIfExists('src/index.css');
  if (indexCssText) {
    errors.push(...checkCssBrandVariables(indexCssText, 'src/index.css'));
  }

  // Unnumbered guard: static D1 SQL interpolation guard on functions/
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

  // Rule 12: test-suite hygiene guard (Tranche 6): no tests/*.test.js file may be a pure
  //     fs.readFileSync grep-only guard; assert module behavior or promote into a lint rule.
  // Rule 13: no tests/*.test.js file and no scripts/*.mjs file may carry an unused named import
  for (const file of walkFiles(path.join(rootDir, 'tests'), ['.js'])) {
    if (!file.endsWith('.test.js')) continue;
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const text = fs.readFileSync(file, 'utf8');
    errors.push(...checkGrepOnlyTestFile(text, rel));
    errors.push(...checkUnusedNamedImports(text, rel));
  }

  // Rule 13 (continued): scripts/*.mjs entry points carry the same unused named import guard
  for (const file of walkFiles(path.join(rootDir, 'scripts'), ['.mjs'])) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const text = fs.readFileSync(file, 'utf8');
    errors.push(...checkUnusedNamedImports(text, rel));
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
