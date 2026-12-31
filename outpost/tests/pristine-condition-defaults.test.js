import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ITEM_CONDITIONS,
  isAuthenticUsedMemorabilia,
  isPristineAuctionItem,
  resolveDefaultItemCondition
} from '../src/utils/itemCategories.js';
import { parsePristineAuctionInvoiceText } from '../src/utils/pdfInvoiceParser.js';
import { resolvePlatformCondition } from '../src/utils/platformListingRules.js';
import { resolveEbayConditionId } from '../functions/api/ebay/tokenHelper.js';
import { onRequestPost as invoicesPost } from '../functions/api/invoices/index.js';
import { onRequestPost as batchImportPost } from '../functions/api/import/batch.js';
import { createToken } from '../functions/utils/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');
const SECRET = 'test-jwt-secret-key-32-bytes-minimum-length-for-hmac';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    prepare(sql) {
      let p = [];
      return {
        bind(...a) { p = a; return this; },
        async first() { return db.prepare(sql).get(...p) || null; },
        async all() { return { results: db.prepare(sql).all(...p) }; },
        async run() { const i = db.prepare(sql).run(...p); return { success: true, meta: { changes: i.changes } }; }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

describe('Pristine condition helpers', () => {
  test('ITEM_CONDITIONS includes Like New and Authentic Used', () => {
    assert.ok(ITEM_CONDITIONS.includes('Like New'));
    assert.ok(ITEM_CONDITIONS.includes('Authentic Used / Game-Used'));
  });

  test('isAuthenticUsedMemorabilia detects used signals and honors negations', () => {
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Game-Used Baseball Signed' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Stage-Played Guitar' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Used drumstick signed' }), true);
    assert.equal(isAuthenticUsedMemorabilia({ notes: 'New/unused jersey' }), false);
    assert.equal(isAuthenticUsedMemorabilia({ notes: 'non-stage-played display guitar' }), false);
    assert.equal(isAuthenticUsedMemorabilia({ item_name: 'Signed Jersey' }), false);
  });

  test('isPristineAuctionItem excludes Amazon/Vine and matches Pristine refs', () => {
    assert.equal(isPristineAuctionItem({}, { invoice_ref: '4876044' }), true);
    assert.equal(isPristineAuctionItem({}, { description: 'Pristine Auction - Invoice #1', invoice_ref: 'X1' }), true);
    assert.equal(isPristineAuctionItem({ source_vendor: 'Pristine Auction' }, {}), true);
    assert.equal(isPristineAuctionItem({ is_vinescout: 1 }, { invoice_ref: '4876044' }), false);
    assert.equal(isPristineAuctionItem({}, { invoice_ref: 'AMAZON-B0ABC-2026' }), false);
  });

  test('resolveDefaultItemCondition defaults, detects used, preserves explicit', () => {
    assert.equal(resolveDefaultItemCondition({ item_name: 'Signed Jersey' }, { invoice_ref: '4876044' }), 'Like New');
    assert.equal(resolveDefaultItemCondition({ item_name: 'Game-Used Bat Signed' }, { invoice_ref: '4876044' }), 'Authentic Used / Game-Used');
    assert.equal(resolveDefaultItemCondition({ item_condition: 'Excellent' }, { invoice_ref: '4876044' }), 'Excellent');
    assert.equal(resolveDefaultItemCondition({ item_name: 'Widget' }, { invoice_ref: 'AMAZON-B0X' }), '');
  });
});

describe('Pristine PDF parser defaults', () => {
  test('lots default to Like New, game-used lots to Authentic Used', () => {
    const text = [
      'Invoice #: 4900001',
      'AUCTIONS WON',
      '4900001-1 8192031 Shawn Kemp Signed Jersey $20.00',
      '4900001-2 8192032 Mike Trout Game-Used Signed Baseball $30.00',
      'ADJUSTMENTS',
      'Sales Tax $1.00'
    ].join('\n');
    const res = parsePristineAuctionInvoiceText(text, '2026-01-01');
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].item_condition, 'Like New');
    assert.equal(res.items[0].source_vendor, 'Pristine Auction');
    assert.equal(res.items[1].item_condition, 'Authentic Used / Game-Used');
  });
});

describe('Platform and eBay condition mapping', () => {
  test('Like New maps correctly per platform', () => {
    assert.equal(resolvePlatformCondition('reverb', 'Like New'), 'Excellent');
    assert.equal(resolvePlatformCondition('mercari', 'Like New'), 'Like new');
    assert.equal(resolvePlatformCondition('facebook', 'Like New'), 'Used - Like New');
    assert.equal(resolvePlatformCondition('whatnot', 'Like New'), 'Near Mint or Better');
  });

  test('Authentic Used maps to Good variants and eBay Used', () => {
    assert.equal(resolvePlatformCondition('reverb', 'Authentic Used / Game-Used'), 'Good');
    assert.equal(resolvePlatformCondition('facebook', 'Authentic Used / Game-Used'), 'Used - Good');
    assert.equal(resolveEbayConditionId(null, 'Authentic Used / Game-Used'), '3000');
    assert.equal(resolveEbayConditionId(null, 'Like New'), '2750');
    assert.equal(resolveEbayConditionId(null, 'New / Unopened'), '1000');
  });
});

describe('Intake endpoints auto-fill Pristine condition', () => {
  let db;
  let cookie;
  const userId = 'usr-pristine-cond';

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(userId, 'pristine-cond@techtrekgt.test', 'hash', 'Tester', 'user', 0);
    const token = await createToken({ userId, email: 'pristine-cond@techtrekgt.test', role: 'user', is_admin: 0 }, SECRET);
    cookie = `auth_token=${token}`;
  });

  test('POST /api/invoices fills Like New and vendor for Pristine invoices', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoice_ref: '5200001',
        description: 'Pristine Auction - Invoice #5200001',
        items: [
          { item_name: 'Signed Jersey', unit_price: 20 },
          { item_name: 'Game-Used Signed Baseball', unit_price: 30 }
        ]
      })
    });
    const res = await invoicesPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 201);
    const rows = db._raw.prepare('SELECT item_name, item_condition, source_vendor FROM auction_items WHERE user_id = ? ORDER BY unit_price').all(userId);
    assert.equal(rows[0].item_condition, 'Like New');
    assert.equal(rows[0].source_vendor, 'Pristine Auction');
    assert.equal(rows[1].item_condition, 'Authentic Used / Game-Used');
  });

  test('POST /api/import/batch fills Like New for Pristine and keeps explicit conditions', async () => {
    const req = new Request('https://techtrekgt.com/outpost/api/import/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        invoices: [{ id: 'inv-pc-1', invoice_ref: '5200002', description: 'Pristine Auction - Invoice #5200002' }],
        items: [
          { id: 'item-pc-1', invoice_id: 'inv-pc-1', item_name: 'Signed Photo', unit_price: 10, true_total_cost: 10 },
          { id: 'item-pc-2', invoice_id: 'inv-pc-1', item_name: 'Signed Helmet', unit_price: 10, true_total_cost: 10, item_condition: 'Excellent' }
        ]
      })
    });
    const res = await batchImportPost({ request: req, env: { DB: db, JWT_SECRET: SECRET } });
    assert.equal(res.status, 200);
    const a = db._raw.prepare('SELECT item_condition, source_vendor FROM auction_items WHERE id = ?').get('item-pc-1');
    const b = db._raw.prepare('SELECT item_condition FROM auction_items WHERE id = ?').get('item-pc-2');
    assert.equal(a.item_condition, 'Like New');
    assert.equal(a.source_vendor, 'Pristine Auction');
    assert.equal(b.item_condition, 'Excellent');
  });
});

// --- Merged from ebay-condition-policy-ui.test.js ---
import {
  INVENTORY_CONDITION_BY_ID,
  INVENTORY_CONDITION_ENUMS,
  OUTPOST_LABEL_BY_ENUM,
  resolveInventoryConditionEnum,
  normalizeConditionPolicy,
  emptyConditionPolicy,
  isInventoryConditionAllowed,
  pickAllowedConditionEnum,
  buildConditionPolicyOptions,
  matchConditionOption,
  pickAllowedConditionLabel,
  matchDescriptorValueId
} from '../functions/utils/ebayConditionPolicy.js';
import { CLIENT_SETTABLE_ATTR_KEYS } from '../functions/utils/itemTypeSchema.js';
import * as tokenHelper from '../functions/api/ebay/tokenHelper.js';

describe('Shared eBay condition policy helpers', () => {
  test('INVENTORY_CONDITION_BY_ID covers every required eBay condition id', () => {
    for (const id of ['1000', '1500', '1750', '2000', '2010', '2020', '2030', '2500', '2750', '3000', '4000', '5000', '6000', '7000']) {
      assert.ok(INVENTORY_CONDITION_BY_ID[id], `missing condition id ${id}`);
    }
    assert.equal(INVENTORY_CONDITION_BY_ID['2750'], 'LIKE_NEW');
    assert.equal(INVENTORY_CONDITION_BY_ID['3000'], 'USED_GOOD');
    assert.equal(INVENTORY_CONDITION_BY_ID['7000'], 'FOR_PARTS_OR_NOT_WORKING');
  });

  test('resolveInventoryConditionEnum maps exact Outpost labels first', () => {
    assert.equal(resolveInventoryConditionEnum(null, 'Excellent'), 'USED_EXCELLENT');
    assert.equal(resolveInventoryConditionEnum(null, 'Flawed / As-Is'), 'FOR_PARTS_OR_NOT_WORKING');
    assert.equal(resolveInventoryConditionEnum(null, 'Mint'), 'LIKE_NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'Near Mint'), 'LIKE_NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'Authentic Used / Game-Used'), 'USED_GOOD');
    assert.equal(resolveInventoryConditionEnum(null, 'New / Unopened'), 'NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'Very Good'), 'USED_VERY_GOOD');
    assert.equal(resolveInventoryConditionEnum(null, 'Good'), 'USED_GOOD');
    assert.equal(resolveInventoryConditionEnum('2750', null), 'LIKE_NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'USED_EXCELLENT'), 'USED_EXCELLENT');
    assert.equal(resolveInventoryConditionEnum(null, 'Brand New'), 'NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'Used'), 'USED_GOOD');
    assert.equal(resolveInventoryConditionEnum(null, 'For parts'), 'FOR_PARTS_OR_NOT_WORKING');
  });

  test('resolveEbayConditionId keeps compatibility and fixes Excellent and Flawed', () => {
    assert.equal(resolveEbayConditionId(null, 'Excellent'), '2500');
    assert.equal(resolveEbayConditionId(null, 'Flawed / As-Is'), '7000');
    assert.equal(resolveEbayConditionId(null, 'New / Unopened'), '1000');
    assert.equal(resolveEbayConditionId(null, 'Like New'), '2750');
    assert.equal(resolveEbayConditionId(null, 'Authentic Used / Game-Used'), '3000');
    assert.equal(resolveEbayConditionId(null, 'Very Good'), '4000');
    assert.equal(resolveEbayConditionId(null, 'Brand New'), '1000');
    assert.equal(resolveEbayConditionId(null, 'Used'), '3000');
    assert.equal(resolveEbayConditionId(null, 'For parts'), '7000');
    assert.equal(resolveEbayConditionId('3000', 'New'), '3000');
  });

  test('tokenHelper re-exports resolveEbayConditionId and resolveInventoryConditionEnum', () => {
    assert.equal(typeof tokenHelper.resolveEbayConditionId, 'function');
    assert.equal(typeof tokenHelper.resolveInventoryConditionEnum, 'function');
    assert.equal(tokenHelper.resolveInventoryConditionEnum(null, 'Excellent'), 'USED_EXCELLENT');
    assert.equal(tokenHelper.resolveEbayConditionId(null, 'Flawed / As-Is'), '7000');
  });
  test('normalizeConditionPolicy returns an empty fallback for missing policies', () => {
    for (const raw of [null, undefined, {}, { itemConditionPolicies: [] }, { itemConditionPolicies: [{}] }]) {
      const policy = normalizeConditionPolicy(raw);
      assert.equal(policy.fallback, true);
      assert.equal(policy.policy_not_required, false);
      assert.deepEqual(policy.condition_options, []);
      assert.deepEqual(policy.allowed_inventory_conditions, []);
      assert.equal(policy.requires_descriptors, false);
      assert.equal(policy.item_condition_required, false);
    }
  });

  test('normalizeConditionPolicy marks an explicit empty policy as policy_not_required', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [
        { categoryId: '27261', itemConditionRequired: false, itemConditions: [] }
      ]
    });
    assert.equal(policy.fallback, true);
    assert.equal(policy.policy_not_required, true);
    assert.equal(policy.item_condition_required, false);
    assert.equal(policy.category_id, '27261');
    assert.deepEqual(policy.condition_options, []);
    assert.deepEqual(policy.allowed_inventory_conditions, []);

    const defaultEmpty = emptyConditionPolicy('27269');
    assert.equal(defaultEmpty.fallback, true);
    assert.equal(defaultEmpty.policy_not_required, false);
    const notRequired = emptyConditionPolicy('27269', true);
    assert.equal(notRequired.fallback, true);
    assert.equal(notRequired.policy_not_required, true);
  });

  test('normalizeConditionPolicy keeps a non-empty policy as policy_not_required false', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        itemConditionRequired: true,
        itemConditions: [{ conditionId: '2750', conditionDescription: 'Graded' }]
      }]
    });
    assert.equal(policy.fallback, false);
    assert.equal(policy.policy_not_required, false);
  });

  test('normalizeConditionPolicy flags requires_descriptors only when descriptors are present', () => {
    const withDescriptors = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        itemConditionRequired: true,
        itemConditions: [
          { conditionId: '2750', conditionDescription: 'Graded', usage: 'OPTIONAL', conditionDescriptors: [{ conditionDescriptorId: '10001' }] },
          { conditionId: '3000', conditionDescription: 'Used', usage: 'OPTIONAL' }
        ]
      }]
    });
    assert.equal(withDescriptors.category_id, '261328');
    assert.equal(withDescriptors.fallback, false);
    assert.equal(withDescriptors.item_condition_required, true);
    assert.equal(withDescriptors.condition_options.length, 2);
    assert.equal(withDescriptors.condition_options[0].requires_descriptors, true);
    assert.equal(withDescriptors.condition_options[1].requires_descriptors, false);
    assert.equal(withDescriptors.requires_descriptors, true);
    assert.deepEqual(withDescriptors.allowed_inventory_conditions, ['LIKE_NEW', 'USED_GOOD']);

    const withoutDescriptors = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '213',
        itemConditionRequired: false,
        itemConditions: [{ conditionId: '3000', conditionDescription: 'Used' }]
      }]
    });
    assert.equal(withoutDescriptors.requires_descriptors, false);
    assert.equal(withoutDescriptors.condition_options[0].requires_descriptors, false);
  });

  test('isInventoryConditionAllowed fails open on missing or fallback policies', () => {
    assert.equal(isInventoryConditionAllowed(null, 'NEW'), true);
    assert.equal(isInventoryConditionAllowed({ fallback: true, allowed_inventory_conditions: [] }, 'NEW'), true);
    assert.equal(isInventoryConditionAllowed({ fallback: false, allowed_inventory_conditions: [] }, 'NEW'), true);
    assert.equal(isInventoryConditionAllowed({ fallback: false, allowed_inventory_conditions: ['LIKE_NEW'] }, 'USED_GOOD'), false);
    assert.equal(isInventoryConditionAllowed({ fallback: false, allowed_inventory_conditions: ['LIKE_NEW'] }, 'LIKE_NEW'), true);
  });

  test('pickAllowedConditionEnum prefers the user value then stable fallback order', () => {
    const policy = { allowed_inventory_conditions: ['NEW', 'LIKE_NEW'] };
    assert.equal(pickAllowedConditionEnum(policy, 'USED_GOOD'), 'LIKE_NEW');
    assert.equal(pickAllowedConditionEnum(policy, 'NEW'), 'NEW');
    assert.equal(pickAllowedConditionEnum(null, 'USED_EXCELLENT'), 'USED_EXCELLENT');
  });

  test('OUTPOST_LABEL_BY_ENUM maps every enum to a valid ITEM_CONDITIONS label', () => {
    assert.equal(OUTPOST_LABEL_BY_ENUM.USED_EXCELLENT, 'Excellent');
    assert.equal(OUTPOST_LABEL_BY_ENUM.FOR_PARTS_OR_NOT_WORKING, 'Flawed / As-Is');
    assert.equal(OUTPOST_LABEL_BY_ENUM.LIKE_NEW, 'Like New');
    assert.equal(OUTPOST_LABEL_BY_ENUM.NEW, 'New / Unopened');
    for (const enumValue of INVENTORY_CONDITION_ENUMS) {
      assert.ok(OUTPOST_LABEL_BY_ENUM[enumValue], `missing label for ${enumValue}`);
      assert.ok(ITEM_CONDITIONS.includes(OUTPOST_LABEL_BY_ENUM[enumValue]), `label for ${enumValue} must exist in ITEM_CONDITIONS`);
    }
  });

  test('resolveEbayConditionId recognizes live trading card descriptions Graded, Ungraded, Poor', () => {
    assert.equal(resolveEbayConditionId(null, 'Graded'), '2750');
    assert.equal(resolveEbayConditionId(null, 'Ungraded'), '4000');
    assert.equal(resolveEbayConditionId(null, 'Poor'), '6000');
    assert.equal(resolveInventoryConditionEnum(null, 'Graded'), 'LIKE_NEW');
    assert.equal(resolveInventoryConditionEnum(null, 'Ungraded'), 'USED_VERY_GOOD');
    assert.equal(resolveInventoryConditionEnum(null, 'Poor'), 'USED_ACCEPTABLE');
  });

  test('normalizeConditionPolicy reads live conditionHelpText and conditionDescriptors', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        categoryTreeId: '0',
        itemConditionRequired: true,
        itemConditions: [
          {
            conditionId: '2750',
            conditionDescription: 'Graded',
            conditionHelpText: 'Graded by a professional grader',
            usage: 'OPTIONAL',
            conditionDescriptors: [{ conditionDescriptorId: '10001', conditionDescriptorName: 'Professional Grader' }]
          },
          { conditionId: 4000, conditionDescription: 'Ungraded', conditionDescriptors: { conditionDescriptorId: '40001' } }
        ]
      }]
    });
    assert.equal(policy.fallback, false);
    assert.equal(policy.condition_options.length, 2);
    assert.equal(policy.condition_options[0].help_text, 'Graded by a professional grader');
    assert.equal(policy.condition_options[0].requires_descriptors, true);
    assert.equal(policy.condition_options[1].condition_id, '4000');
    assert.equal(policy.condition_options[1].requires_descriptors, true);
    assert.equal(policy.requires_descriptors, true);
  });

  test('buildConditionPolicyOptions uses eBay conditionDescription labels without collapsing options', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '27261',
        itemConditionRequired: true,
        itemConditions: [
          { conditionId: '1000', conditionDescription: 'New' },
          { conditionId: '1500', conditionDescription: 'New other (see details)' },
          { conditionId: '3000', conditionDescription: 'Used' }
        ]
      }]
    });
    const options = buildConditionPolicyOptions(policy);
    assert.deepEqual(options.map(o => o.label), ['New', 'New other (see details)', 'Used']);
    assert.deepEqual(options.map(o => o.inventory_condition), ['NEW', 'NEW_OTHER', 'USED_GOOD']);
    assert.equal(options[1].condition_id, '1500');
  });

  test('normalizeConditionPolicy reads nested conditionDescriptorConstraint for mode, cardinality, usage, and maxLength', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        itemConditionRequired: true,
        itemConditions: [
          {
            conditionId: '2750',
            conditionDescription: 'Graded',
            conditionDescriptors: [
              {
                conditionDescriptorId: '10001',
                conditionDescriptorName: 'Professional Grader',
                conditionDescriptorHelpText: 'Grading company',
                conditionDescriptorValues: [
                  { conditionDescriptorValueId: '50001', conditionDescriptorValueName: 'PSA', conditionDescriptorValueHelpText: 'Leading grader' },
                  { conditionDescriptorValueId: '50002', conditionDescriptorValueContent: 'BGS' }
                ],
                conditionDescriptorConstraint: { mode: 'SELECTION_ONLY', cardinality: 'MULTI', usage: 'REQUIRED' }
              },
              {
                conditionDescriptorId: '10003',
                conditionDescriptorName: 'Certification Number',
                conditionDescriptorHelpText: 'Slab cert number',
                conditionDescriptorConstraint: { mode: 'FREE_TEXT', cardinality: 'SINGLE', usage: 'OPTIONAL', maxLength: 12 }
              }
            ]
          },
          {
            conditionId: '4000',
            conditionDescription: 'Ungraded',
            conditionDescriptors: [
              {
                conditionDescriptorId: '40001',
                conditionDescriptorName: 'Card Condition',
                conditionDescriptorValues: [
                  { conditionDescriptorValueId: '400011', conditionDescriptorValueName: 'Near Mint or Better' }
                ]
              },
              { conditionDescriptorName: 'Descriptor without an id' }
            ]
          }
        ]
      }]
    });

    const graded = policy.condition_options[0].condition_descriptors;
    assert.equal(graded.length, 2);
    assert.deepEqual(graded[0], {
      condition_descriptor_id: '10001',
      condition_descriptor_name: 'Professional Grader',
      required: true,
      mode: 'SELECTION_ONLY',
      cardinality: 'MULTI',
      help_text: 'Grading company',
      max_length: 0,
      values: [
        { id: '50001', content: 'PSA', help_text: 'Leading grader' },
        { id: '50002', content: 'BGS', help_text: '' }
      ]
    });
    assert.deepEqual(graded[1], {
      condition_descriptor_id: '10003',
      condition_descriptor_name: 'Certification Number',
      required: false,
      mode: 'FREE_TEXT',
      cardinality: 'SINGLE',
      help_text: 'Slab cert number',
      max_length: 12,
      values: []
    });

    const ungraded = policy.condition_options[1].condition_descriptors;
    assert.equal(ungraded.length, 1, 'descriptors without an id must be dropped');
    assert.equal(ungraded[0].condition_descriptor_id, '40001');
    assert.equal(ungraded[0].mode, 'SELECTION_ONLY', 'mode defaults to SELECTION_ONLY when values exist');
    assert.equal(ungraded[0].cardinality, 'SINGLE');
    assert.equal(ungraded[0].required, true, 'SELECTION_ONLY descriptors on 4000 default to required');
  });

  test('buildConditionPolicyOptions forwards condition_descriptors per option', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        itemConditionRequired: true,
        itemConditions: [
          {
            conditionId: '2750',
            conditionDescription: 'Graded',
            conditionDescriptors: [
              {
                conditionDescriptorId: '10001',
                conditionDescriptorName: 'Professional Grader',
                conditionDescriptorValues: [{ conditionDescriptorValueId: '50001', conditionDescriptorValueName: 'PSA' }]
              }
            ]
          },
          { conditionId: '3000', conditionDescription: 'Used' }
        ]
      }]
    });
    const options = buildConditionPolicyOptions(policy);
    assert.equal(options[0].condition_descriptors.length, 1);
    assert.equal(options[0].condition_descriptors[0].condition_descriptor_name, 'Professional Grader');
    assert.equal(options[0].condition_descriptors[0].values[0].content, 'PSA');
    assert.deepEqual(options[1].condition_descriptors, []);
  });

  test('matchDescriptorValueId prefers exact content, then id, then a leading token prefix', () => {
    const values = [
      { id: '50011', content: '10', help_text: '' },
      { id: '50012', content: '9.5', help_text: '' },
      { id: '50013', content: '10 GEM MT', help_text: '' }
    ];
    assert.equal(matchDescriptorValueId(values, ['10']), '50011');
    assert.equal(matchDescriptorValueId(values, ['9.5']), '50012');
    assert.equal(matchDescriptorValueId([{ id: '50013', content: '10 GEM MT' }], ['10']), '50013');
    assert.equal(matchDescriptorValueId([{ id: 'psa', content: 'Professional Sports Authenticator' }], ['PSA']), 'psa');
    assert.equal(
      matchDescriptorValueId([{ id: '50001', content: 'PSA' }, { id: '50009', content: 'PSA/DNA' }], ['PSA']),
      '50001'
    );
    assert.equal(matchDescriptorValueId(values, ['']), '');
    assert.equal(matchDescriptorValueId([], ['10']), '');
  });

  test('CLIENT_SETTABLE_ATTR_KEYS allows condition_descriptors and keeps server-managed keys excluded', () => {
    assert.ok(CLIENT_SETTABLE_ATTR_KEYS.includes('condition_descriptors'));
    for (const key of ['sale_price', 'sold_at', 'source', 'ebay_order_id', 'outpost_liquidated']) {
      assert.equal(CLIENT_SETTABLE_ATTR_KEYS.includes(key), false, `${key} must never be client-settable`);
    }
  });

  test('label collision regression: Like New is disallowed when only NEW_OTHER is allowed', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '27269',
        itemConditionRequired: true,
        itemConditions: [
          { conditionId: '1500', conditionDescription: 'New other (see details)' },
          { conditionId: '3000', conditionDescription: 'Used' }
        ]
      }]
    });
    assert.equal(matchConditionOption(policy, 'Like New'), null);
    assert.equal(matchConditionOption(policy, 'Mint'), null);
    assert.equal(isInventoryConditionAllowed(policy, resolveInventoryConditionEnum(null, 'Like New')), false);
    const suggested = pickAllowedConditionLabel(policy, 'Like New');
    assert.equal(suggested, 'Used');
    assert.ok(matchConditionOption(policy, suggested), 'Use button label must resolve to an allowed option');
  });

  test('Mint does not match Graded on descriptor categories and suggests Ungraded', () => {
    const policy = normalizeConditionPolicy({
      itemConditionPolicies: [{
        categoryId: '261328',
        itemConditionRequired: true,
        itemConditions: [
          { conditionId: '2750', conditionDescription: 'Graded', conditionDescriptors: [{ conditionDescriptorId: '10001' }] },
          { conditionId: '3000', conditionDescription: 'Used' },
          { conditionId: '4000', conditionDescription: 'Ungraded' }
        ]
      }]
    });
    assert.equal(matchConditionOption(policy, 'Mint'), null);
    assert.equal(matchConditionOption(policy, 'Near Mint'), null);
    assert.equal(matchConditionOption(policy, 'Like New'), null);
    assert.equal(matchConditionOption(policy, 'Very Good'), null);

    const graded = matchConditionOption(policy, 'Graded');
    assert.ok(graded, 'Graded must match by exact label');
    assert.equal(graded.label, 'Graded');
    assert.equal(graded.condition_id, '2750');
    assert.equal(graded.requires_descriptors, true);
    assert.equal(matchConditionOption(policy, 'Ungraded').label, 'Ungraded');
    assert.equal(matchConditionOption(policy, 'Good').label, 'Used');

    assert.equal(pickAllowedConditionLabel(policy, 'Mint'), 'Ungraded');
    assert.equal(pickAllowedConditionLabel(policy, 'Near Mint'), 'Ungraded');
    assert.equal(pickAllowedConditionLabel(policy, 'Very Good'), 'Ungraded');
    assert.equal(pickAllowedConditionLabel(policy, 'Graded'), 'Graded');
    const suggestion = pickAllowedConditionLabel(policy, 'Mint');
    assert.ok(matchConditionOption(policy, suggestion), 'Use Ungraded must resolve to an allowed option and clear the warning');
  });
});
