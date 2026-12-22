import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  normalizeAspectDefs,
  matchAspectAllowedValue,
  mergeAspectPrefill,
  resolveAspectFieldForName,
  resolveAspectValueFromItem
} from '../src/utils/ebayAspectsForm.js';
import {
  resolveCategoryPathForId,
  roundTargetNet,
  formatTargetNetInput
} from '../src/utils/ebayEnrichment.js';
import { buildFormFromItem, buildItemPayloadFromForm } from '../src/utils/itemFormMapper.js';
import { onRequestGet as taxonomyAspectsHandler } from '../functions/api/ebay/taxonomy/aspects.js';
import { resolveEbayCategoryNameAndPath } from '../functions/api/ebay/tokenHelper.js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

function readOutpostFile(relativePath) {
  return fs.readFileSync(path.join(outpostRoot, relativePath), 'utf8');
}

const defs27269 = normalizeAspectDefs(
  [{ name: 'Player', required: true, usage: 'REQUIRED', mode: 'SELECTION_ONLY', values: ['Marcus Smart', 'Jayson Tatum'] }],
  [
    { name: 'Team', usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', values: ['Los Angeles Lakers', 'Boston Celtics'] },
    { name: 'Sport', usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', values: ['Basketball', 'Football'] },
    {
      name: 'Autograph Authentication',
      usage: 'RECOMMENDED',
      mode: 'SELECTION_ONLY',
      values: ['Beckett Authentication Services (BAS)', 'James Spence Authentication (JSA)', 'PSA/DNA']
    }
  ]
);

const defByName = name => defs27269.find(def => def.name === name);

describe('Phase 3c acceptance: aspect dropdown prefill after manual category entry', () => {
  it('prefills Player, Team, Sport, and Autograph Authentication for category 27269', () => {
    const itemState = {
      athlete: 'Marcus Smart',
      team_or_band: 'Lakers',
      sport_genre: 'Basketball',
      authenticator: 'Beckett',
      specs: ''
    };
    const values = mergeAspectPrefill(defs27269, { existing: {}, specs: '', itemState });
    assert.equal(values.Player, 'Marcus Smart');
    assert.equal(values.Team, 'Los Angeles Lakers');
    assert.equal(values.Sport, 'Basketball');
    assert.equal(values['Autograph Authentication'], 'Beckett Authentication Services (BAS)');
    assert.deepEqual(Object.keys(values).sort(), ['Autograph Authentication', 'Player', 'Sport', 'Team'].sort());
  });

  it('re-runs the prefill without churn once values are already populated', () => {
    const itemState = { athlete: 'Marcus Smart', team_or_band: 'Lakers', sport_genre: 'Basketball', authenticator: 'Beckett' };
    const first = mergeAspectPrefill(defs27269, { existing: {}, specs: '', itemState });
    const second = mergeAspectPrefill(defs27269, { existing: first, specs: '', itemState });
    assert.equal(second, first, 'unchanged prefills must return the existing map reference');
  });

  it('never overwrites touched or already selected aspect values', () => {
    const existing = { Team: 'Boston Celtics' };
    const touched = new Set(['Player']);
    const values = mergeAspectPrefill(defs27269, {
      existing,
      specs: '',
      itemState: { athlete: 'Marcus Smart', team_or_band: 'Lakers', sport_genre: 'Basketball', authenticator: 'Beckett' },
      touched
    });
    assert.equal(values.Team, 'Boston Celtics', 'existing aspect values must win');
    assert.equal(values.Player, undefined, 'user-touched aspects must never be prefilled again');
    assert.equal(values.Sport, 'Basketball');
  });

  it('prefills later guardrail edits when the touched guard allows it', () => {
    const first = mergeAspectPrefill(defs27269, {
      existing: {},
      specs: '',
      itemState: { athlete: '', team_or_band: '', sport_genre: '', authenticator: '' }
    });
    assert.deepEqual(first, {});
    const hydrated = mergeAspectPrefill(defs27269, {
      existing: first,
      specs: '',
      itemState: { athlete: 'Marcus Smart', team_or_band: 'Lakers', sport_genre: 'Basketball', authenticator: 'Beckett' },
      touched: new Set()
    });
    assert.equal(hydrated.Player, 'Marcus Smart');
    assert.equal(hydrated.Team, 'Los Angeles Lakers');
  });

  it('maps the Sport aspect onto the sport_genre guardrail field', () => {
    assert.equal(resolveAspectFieldForName('Sport'), 'sport_genre');
    assert.equal(resolveAspectValueFromItem('Sport', { sport_genre: 'Basketball' }), 'Basketball');
  });
});

describe('Phase 3c acceptance: SELECTION_ONLY allowed value matching', () => {
  it('matches curated authenticator aliases and unambiguous team suffixes', () => {
    const auth = defByName('Autograph Authentication');
    assert.equal(matchAspectAllowedValue(auth, 'Beckett'), 'Beckett Authentication Services (BAS)');
    assert.equal(matchAspectAllowedValue(defByName('Team'), 'Lakers'), 'Los Angeles Lakers');
    assert.equal(matchAspectAllowedValue(defByName('Team'), 'boston celtics'), 'Boston Celtics');
    assert.equal(matchAspectAllowedValue(defByName('Sport'), 'basketball'), 'Basketball');
    assert.equal(matchAspectAllowedValue({ values: ['Beckett Authentication Services (BAS)', 'PSA/DNA'] }, 'PSA'), 'PSA/DNA');
    assert.equal(matchAspectAllowedValue({ values: ['James Spence Authentication (JSA)'] }, 'JSA'), 'James Spence Authentication (JSA)');
    assert.equal(matchAspectAllowedValue({ values: ['Fanatics Authentic'] }, 'Fanatics'), 'Fanatics Authentic');
    assert.equal(matchAspectAllowedValue({ values: ['Steiner Sports'] }, 'Steiner'), 'Steiner Sports');
  });

  it('resolves Lakers to Los Angeles Lakers even when Minneapolis and South Bay Lakers exist', () => {
    assert.equal(
      matchAspectAllowedValue(
        { mode: 'SELECTION_ONLY', values: ['Los Angeles Lakers', 'Minneapolis Lakers', 'South Bay Lakers'] },
        'Lakers'
      ),
      'Los Angeles Lakers'
    );
    assert.equal(
      matchAspectAllowedValue(
        { mode: 'SELECTION_ONLY', values: ['Los Angeles Lakers', 'Minneapolis Lakers'] },
        'lakers'
      ),
      'Los Angeles Lakers'
    );
  });

  it('drops ambiguous or unknown shorthands on SELECTION_ONLY instead of guessing, and preserves FREE_TEXT with suggestions', () => {
    assert.equal(
      matchAspectAllowedValue({ mode: 'SELECTION_ONLY', values: ['New York Giants', 'San Francisco Giants'] }, 'Giants'),
      ''
    );
    assert.equal(matchAspectAllowedValue(defByName('Team'), 'Seattle Supersonics'), '');
    assert.equal(matchAspectAllowedValue({ values: [] }, 'Marcus Smart'), 'Marcus Smart');

    const freeTextPlayer = {
      name: 'Player',
      required: true,
      usage: 'REQUIRED',
      mode: 'FREE_TEXT',
      values: ['LeBron James', 'Kobe Bryant', 'Magic Johnson']
    };
    assert.equal(matchAspectAllowedValue(freeTextPlayer, 'Marcus Smart'), 'Marcus Smart');
    const prefilled = mergeAspectPrefill(
      [freeTextPlayer],
      { existing: {}, specs: '', itemState: { athlete: 'Marcus Smart' } }
    );
    assert.equal(prefilled.Player, 'Marcus Smart');

    const freeTextTeam = {
      name: 'Team',
      mode: 'FREE_TEXT',
      values: ['Los Angeles Lakers', 'Minneapolis Lakers']
    };
    assert.equal(matchAspectAllowedValue(freeTextTeam, 'Lakers'), 'Los Angeles Lakers');
    assert.equal(matchAspectAllowedValue(freeTextTeam, 'Custom Exhibition Squad'), 'Custom Exhibition Squad');
  });

  it('coerces multi-select allowed values and drops unmatched entries', () => {
    const multi = { name: 'Team', mode: 'SELECTION_ONLY', cardinality: 'MULTI', values: ['Los Angeles Lakers', 'Boston Celtics'] };
    assert.deepEqual(matchAspectAllowedValue(multi, ['Lakers', 'Celtics', 'Unknown']), ['Los Angeles Lakers', 'Boston Celtics']);
  });
});

describe('Phase 3c acceptance: manual leaf id category_path hydration', () => {
  it('resolves a breadcrumb from suggestions, conditions, aspects, or the active path', () => {
    assert.equal(
      resolveCategoryPathForId('27269', { suggestions: [{ categoryId: '27269', path: 'Sports Memorabilia > Autographs' }] }),
      'Sports Memorabilia > Autographs'
    );
    assert.equal(
      resolveCategoryPathForId('27269', { suggestions: [{ categoryId: '261328', path: 'Sports Cards > Trading Card Singles' }] }),
      ''
    );
    assert.equal(
      resolveCategoryPathForId('27269', { conditions: { category_id: '27269', category_path: 'Collectibles > Autographs' } }),
      'Collectibles > Autographs'
    );
    assert.equal(
      resolveCategoryPathForId('27269', { aspects: { category_id: '27269', category_path: 'Sports > Memorabilia' } }),
      'Sports > Memorabilia'
    );
    assert.equal(
      resolveCategoryPathForId('27269', { currentCategoryId: '27269', currentCategoryPath: 'Sports > Memorabilia' }),
      'Sports > Memorabilia'
    );
    assert.equal(
      resolveCategoryPathForId('27269', { currentCategoryId: '261328', currentCategoryPath: 'Stale > Path' }),
      '',
      'a stale path from a different leaf id must never hydrate the new category'
    );
    assert.equal(resolveCategoryPathForId('', { categoryPath: 'Ignored' }), '');
  });
});

describe('Phase 3c acceptance: Target Net 2-decimal rounding', () => {
  it('rounds floating point artifacts to cents and clears empty or invalid input', () => {
    assert.equal(roundTargetNet(38.68000030517578), 38.68);
    assert.equal(roundTargetNet('38.68000030517578'), 38.68);
    assert.equal(String(roundTargetNet('38.68000030517578')), '38.68');
    assert.equal(roundTargetNet(27.309999465942383), 27.31);
    assert.equal(String(roundTargetNet('27.309999465942383')), '27.31');
    assert.equal(roundTargetNet('38.68'), 38.68);
    assert.equal(roundTargetNet(0), 0);
    assert.equal(roundTargetNet(''), '');
    assert.equal(roundTargetNet(null), '');
    assert.equal(roundTargetNet(undefined), '');
    assert.equal(roundTargetNet('not a number'), '');

    // formatTargetNetInput cleans float artifacts while preserving in-progress typing
    assert.equal(formatTargetNetInput(38.68000030517578), '38.68');
    assert.equal(formatTargetNetInput('38.68000030517578'), '38.68');
    assert.equal(formatTargetNetInput(27.309999465942383), '27.31');
    assert.equal(formatTargetNetInput('27.309999465942383'), '27.31');
    assert.equal(formatTargetNetInput('38.0'), '38.0');
    assert.equal(formatTargetNetInput('38.60'), '38.60');
    assert.equal(formatTargetNetInput(''), '');
    assert.equal(formatTargetNetInput(null), '');

    // itemFormMapper hydrates and serializes rounded target_net values
    const hydrated = buildFormFromItem({ id: 'it-1', target_net: 38.68000030517578 });
    assert.equal(hydrated.target_net, '38.68');
    const serialized = buildItemPayloadFromForm({ ...hydrated, target_net: '27.309999465942383' });
    assert.equal(serialized.target_net, 27.31);
  });
});

describe('Phase 3c acceptance: taxonomy/aspects category_path breadcrumb hydration', () => {
  it('resolves multi-segment ancestor path from real eBay CategoryTreeNode schema (no categoryTreeNodeId) and backfills leaf-only KV entries', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(auctionSchema);
    const userId = 'usr-tax-crumb';
    const jwtSecret = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';
    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, token_version)
      VALUES (?, ?, 'hash', 'Crumb Tester', 'Active', 1, 1)
    `).run(userId, 'crumb@techtrek.test');
    const token = await createToken({ userId, email: 'crumb@techtrek.test', tv: 1 }, jwtSecret);

    const mockDb = {
      prepare(sql) {
        let params = [];
        return {
          bind(...p) { params = p; return this; },
          first() { return db.prepare(sql).get(...params) || null; },
          all() { return { results: db.prepare(sql).all(...params) }; },
          run() {
            const info = db.prepare(sql).run(...params);
            return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
          }
        };
      }
    };

    const kvStore = new Map();
    const mockKv = {
      async get(key, opts) {
        const raw = kvStore.get(key);
        if (!raw) return null;
        return opts?.type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(key, value) {
        kvStore.set(key, String(value));
      }
    };

    // Seed poisoned v1 tree (all nodeId/parentNodeId null) and leaf-only cached aspects entry
    kvStore.set('ebay_taxonomy_tree:v1:0', JSON.stringify({
      categories: [
        { categoryId: '0', categoryName: 'Root', nodeId: null, parentNodeId: null },
        { categoryId: '27269', categoryName: 'Jerseys', nodeId: null, parentNodeId: null }
      ]
    }));
    kvStore.set('ebay_tax_aspects:v1:27269', JSON.stringify({
      success: true,
      category_id: '27269',
      category_tree_id: '0',
      category_path: 'Jerseys',
      required: [{ name: 'Player', required: true, mode: 'FREE_TEXT', values: ['LeBron James'] }],
      recommended: [],
      total_aspects: 1
    }));

    const expectedBreadcrumb = 'Sports Mem, Cards & Fan Shop > Autographs-Original > Basketball-NBA > Jerseys';
    let treeFetchCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/identity/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'app-crumb-tok', expires_in: 7200 }), { status: 200 });
      }
      if (s.includes('/commerce/taxonomy/v1/category_tree/0/get_item_aspects_for_category')) {
        return new Response(JSON.stringify({
          aspects: [
            {
              localizedAspectName: 'Player',
              aspectConstraint: { aspectRequired: true, aspectMode: 'FREE_TEXT' },
              aspectValues: [{ localizedValue: 'LeBron James' }]
            }
          ]
        }), { status: 200 });
      }
      if (s.includes('/commerce/taxonomy/v1/category_tree/0')) {
        treeFetchCount++;
        // Real eBay Commerce Taxonomy API schema: NO categoryTreeNodeId or parentCategoryTreeNodeId
        return new Response(JSON.stringify({
          categoryTreeId: '0',
          rootCategoryNode: {
            category: { categoryId: '0', categoryName: 'Root' },
            categoryTreeNodeLevel: 0,
            childCategoryTreeNodes: [
              {
                category: { categoryId: '64482', categoryName: 'Sports Mem, Cards & Fan Shop' },
                categoryTreeNodeLevel: 1,
                parentCategoryTreeNodeHref: 'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_category_subtree?category_id=0',
                childCategoryTreeNodes: [
                  {
                    category: { categoryId: '51', categoryName: 'Autographs-Original' },
                    categoryTreeNodeLevel: 2,
                    parentCategoryTreeNodeHref: 'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_category_subtree?category_id=64482',
                    childCategoryTreeNodes: [
                      {
                        category: { categoryId: '27268', categoryName: 'Basketball-NBA' },
                        categoryTreeNodeLevel: 3,
                        parentCategoryTreeNodeHref: 'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_category_subtree?category_id=51',
                        childCategoryTreeNodes: [
                          {
                            category: { categoryId: '27269', categoryName: 'Jerseys' },
                            categoryTreeNodeLevel: 4,
                            leafCategoryTreeNode: true,
                            parentCategoryTreeNodeHref: 'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_category_subtree?category_id=27268'
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        }), { status: 200 });
      }
      return new Response('Unexpected', { status: 500 });
    };

    try {
      const env = {
        DB: mockDb,
        JWT_SECRET: jwtSecret,
        EBAY_CLIENT_ID: 'test-sbx-crumb-id',
        EBAY_CLIENT_SECRET: 'test-secret',
        EBAY_ENV: 'sandbox',
        RATE_LIMIT_KV: mockKv
      };
      // Direct helper assertion on real-schema tree
      const direct = await resolveEbayCategoryNameAndPath(env, 'app-crumb-tok', '27269');
      assert.deepEqual(direct, {
        name: 'Sports Mem, Cards & Fan Shop:Autographs-Original:Basketball-NBA:Jerseys',
        path: expectedBreadcrumb
      });
      assert.equal(treeFetchCount, 1);

      const storedV2Tree = JSON.parse(kvStore.get('ebay_taxonomy_tree:v2:0'));
      const storedLeaf = storedV2Tree.categories.find(c => c.categoryId === '27269');
      assert.equal(storedLeaf.nodeId, '27269');
      assert.equal(storedLeaf.parentNodeId, '27268');

      // Leaf-only cached aspects entry must backfill to full ancestor breadcrumb (excluding Root)
      const reqCached = new Request('https://techtrekgt.com/outpost/api/ebay/taxonomy/aspects?category_id=27269', {
        method: 'GET',
        headers: { Cookie: `auth_token=${token}` }
      });
      const resCached = await taxonomyAspectsHandler({ request: reqCached, env });
      assert.equal(resCached.status, 200);
      const bodyCached = await resCached.json();
      assert.equal(bodyCached.cached, true);
      assert.equal(bodyCached.category_path, expectedBreadcrumb);
      assert.equal(bodyCached.category_path_v, 2);
      const updatedCache = JSON.parse(kvStore.get('ebay_tax_aspects:v1:27269'));
      assert.equal(updatedCache.category_path, expectedBreadcrumb);
      assert.equal(updatedCache.category_path_v, 2);
      assert.equal(treeFetchCount, 1, 'cached v2 tree must be reused without refetching');

      const reqFresh = new Request('https://techtrekgt.com/outpost/api/ebay/taxonomy/aspects?category_id=27269&force=1', {
        method: 'GET',
        headers: { Cookie: `auth_token=${token}` }
      });
      const resFresh = await taxonomyAspectsHandler({ request: reqFresh, env });
      assert.equal(resFresh.status, 200);
      const bodyFresh = await resFresh.json();
      assert.equal(bodyFresh.cached, false);
      assert.equal(bodyFresh.category_path, expectedBreadcrumb);
      assert.equal(bodyFresh.category_path_v, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe('Phase 3c acceptance wiring (source-level)', () => {
  it('ListingCopyModal prefills on defs load and on guardrail hydration while honoring the touch guard', () => {
    const modal = readOutpostFile('src/components/ListingCopyModal.jsx');
    assert.ok(modal.includes('mergeAspectPrefill(aspectDefs'));
    assert.ok(modal.includes('aspectTouchedRef.current.has(name)'));
    assert.ok(modal.includes('}, [isOpen, aspectDefs, aspectItemFieldState, specs]);'));
    assert.ok(modal.includes('const aspectItemFieldState = useMemo('));
  });

  it('ListingCopyModal hydrates and upgrades leaf-only category_path, and EbayCategoryPicker renders it in full', () => {
    const modal = readOutpostFile('src/components/ListingCopyModal.jsx');
    const picker = readOutpostFile('src/components/listing/EbayCategoryPicker.jsx');
    assert.ok(modal.includes('setEbayCategoryPath(resolveCategoryPathForId(cleanId'));
    assert.ok(modal.includes('resolveCategoryPathForId(cleanCategoryId, { conditions: res })'));
    assert.ok(modal.includes('resolveCategoryPathForId(cleanCategoryId, { aspects: res })'));
    assert.ok(modal.includes("!prev.includes(' > ') && resolvedAspectPath.includes(' > ')"));
    assert.ok(modal.includes("!prev.includes(' > ') && resolvedPath.includes(' > ')"));
    assert.ok(modal.includes('category_path: ebayCategoryPath?.trim() || null'));
    assert.ok(picker.includes('{ebayCategoryPath || `Category #${ebayCategoryId}`}'));
    assert.equal(picker.includes('truncate font-semibold">{ebayCategoryPath'), false);
    assert.ok(picker.includes('break-words">\r\n              {ebayCategoryPath') || picker.includes('break-words">\n              {ebayCategoryPath'));
  });

  it('suppresses the legacy Seller Hub descriptor warning while the condition is disallowed', () => {
    const modal = readOutpostFile('src/components/ListingCopyModal.jsx');
    const details = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    assert.ok(modal.includes('conditionRequiresDescriptors && isConditionAllowed && conditionDescriptorDefs.length === 0'));
    assert.ok(details.includes('hasCategoryPolicyOptions && currentConditionAllowed && categoryConditions?.requires_descriptors && !hasConditionDescriptors'));
    assert.ok(modal.includes('eBay may require card or coin condition descriptors'));
    assert.ok(details.includes('eBay may require card or coin condition descriptors'));
  });

  it('renders strict <select> only for SELECTION_ONLY and <input> with <datalist> for FREE_TEXT suggestions', () => {
    const aspects = readOutpostFile('src/components/listing/EbayAspectFields.jsx');
    assert.ok(aspects.includes("=== 'SELECTION_ONLY'"));
    assert.ok(aspects.includes('const hasStrictChoices = isSelectionOnly && values.length > 0;'));
    assert.ok(aspects.includes('const hasSuggestions = !isSelectionOnly && values.length > 0;'));
    assert.ok(aspects.includes('<datalist id={datalistId}>'));
    assert.ok(aspects.includes('list={datalistId}'));
  });

  it('rounds Target Net in the modal, mapper, and renders decimal text inputs without float32 spinbutton coercion', () => {
    const modal = readOutpostFile('src/components/ListingCopyModal.jsx');
    const details = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    const editDetails = readOutpostFile('src/components/edit/EditTabDetails.jsx');
    assert.ok(modal.includes("setTargetNet(seedPrice ? String(roundTargetNet(seedPrice)) : '');"));
    assert.ok(modal.includes('? roundTargetNet(targetNet) : null'));
    assert.ok(modal.includes('onApplyTargetPrice={val => {'));
    assert.ok(details.includes('value={formatTargetNetInput(targetNet)}'));
    assert.ok(editDetails.includes('value={formatTargetNetInput(form.target_net)}'));
    // Must use type="text" inputMode="decimal" so Chromium AXTree never converts 38.68/27.31 to float32 kValueForRange
    const detailsInputMatch = details.match(/Target Net Payout \(\$\)[\s\S]{0,400}<input([\s\S]*?)\/>/);
    const editInputMatch = editDetails.match(/Target Net Payout \(\$\)[\s\S]{0,400}<input([\s\S]*?)\/>/);
    assert.ok(detailsInputMatch && detailsInputMatch[1].includes('type="text"') && detailsInputMatch[1].includes('inputMode="decimal"'));
    assert.equal(detailsInputMatch[1].includes('type="number"'), false);
    assert.ok(editInputMatch && editInputMatch[1].includes('type="text"') && editInputMatch[1].includes('inputMode="decimal"'));
    assert.equal(editInputMatch[1].includes('type="number"'), false);
    assert.equal(formatTargetNetInput(38.68), '38.68');
    assert.equal(formatTargetNetInput(27.31), '27.31');
    assert.equal(formatTargetNetInput('38.68000030517578'), '38.68');
    assert.equal(formatTargetNetInput('27.309999465942383'), '27.31');
  });

  it('raises helper text contrast in the category picker and aspect fields', () => {
    const picker = readOutpostFile('src/components/listing/EbayCategoryPicker.jsx');
    const aspects = readOutpostFile('src/components/listing/EbayAspectFields.jsx');
    assert.equal(picker.includes('text-slate-500'), false);
    assert.equal(aspects.includes('text-slate-500'), false);
    assert.ok(picker.includes('text-slate-400'));
    assert.ok(aspects.includes('text-slate-400'));
  });

  it('keeps zero em dashes across every file touched by this fix', () => {
    const files = [
      'src/utils/ebayAspectsForm.js',
      'src/utils/ebayEnrichment.js',
      'src/utils/itemFormMapper.js',
      'functions/utils/ebayAspects.js',
      'functions/api/ebay/taxonomy/aspects.js',
      'functions/api/ebay/tokenHelper.js',
      'src/components/ListingCopyModal.jsx',
      'src/components/listing/ListingDetailsForm.jsx',
      'src/components/edit/EditTabDetails.jsx',
      'src/components/listing/EbayCategoryPicker.jsx',
      'src/components/listing/EbayAspectFields.jsx',
      'tests/phase3c-aspects-prefill.test.js'
    ];
    const offenders = files.filter(relativePath => readOutpostFile(relativePath).includes('\u2014'));
    assert.deepEqual(offenders, []);
  });
});
