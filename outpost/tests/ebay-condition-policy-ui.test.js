import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INVENTORY_CONDITION_BY_ID,
  INVENTORY_CONDITION_ENUMS,
  OUTPOST_LABEL_BY_ENUM,
  resolveEbayConditionId,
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
import { ITEM_CONDITIONS, CLIENT_SETTABLE_ATTR_KEYS } from '../functions/utils/itemTypeSchema.js';
import * as tokenHelper from '../functions/api/ebay/tokenHelper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');

function readOutpostFile(relativePath) {
  return fs.readFileSync(path.join(outpostRoot, relativePath), 'utf8');
}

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

describe('Category condition policy frontend wiring (source-level)', () => {
  test('auctionApi exports fetchEbayCategoryConditions against the new route', () => {
    const source = readOutpostFile('src/utils/auctionApi.js');
    assert.ok(source.includes('export const fetchEbayCategoryConditions'));
    assert.ok(source.includes('/api/ebay/category-conditions?category_id='));
  });

  test('ListingCopyModal owns the debounced race-guarded policy fetch and publish guard', () => {
    const source = readOutpostFile('src/components/ListingCopyModal.jsx');
    for (const token of [
      'conditionPolicyReqIdRef',
      'fetchEbayCategoryConditions',
      'buildConditionPolicyOptions',
      'matchConditionOption',
      'pickAllowedConditionLabel',
      'condition_policy_allowed',
      'condition_description:',
      'condition_enum:',
      'condition_id:',
      '}, 300);',
      '{ force: true }',
      '[isOpen, ebayCategoryId, item?.id]',
      'is not allowed for eBay category',
      'ebayCategoryId={ebayCategoryId}',
      'categoryConditions={categoryConditions}',
      'loadingCategoryConditions={loadingCategoryConditions}',
      'conditionPolicyMessage={conditionPolicyMessage}',
      'onApplyPolicyCondition={handleApplyPolicyCondition}',
      'condition descriptors'
    ]) {
      assert.ok(source.includes(token), `ListingCopyModal.jsx must include ${token}`);
    }
    assert.ok(source.includes('Use ${suggestedPolicyLabel}'), 'one-click Use label action must exist');
    assert.ok(
      source.includes('firstRes.fallback === true && firstRes.policy_not_required !== true'),
      'force retry must be skipped when policy_not_required is true'
    );
    assert.ok(
      source.includes("setCategoryConditions(res && typeof res === 'object' ? res : null)"),
      'policy_not_required responses must still be stored for the UI note'
    );
    assert.equal(
      source.includes('conditionPolicyReqIdRef.current += 1'),
      false,
      'item-switch reset must not bump the request latch and drop the in-flight category policy response'
    );
  });

  test('ListingCopyModal wires Phase 3b descriptor state, prefill, save, and publish payload', () => {
    const source = readOutpostFile('src/components/ListingCopyModal.jsx');
    for (const token of [
      'conditionDescriptorValues',
      'conditionDescriptorInfo',
      'descriptorTouchedRef',
      'lastDescriptorConditionIdRef',
      'matchedConditionDescriptorId',
      'conditionDescriptorDefs',
      'conditionDescriptorPayload',
      'missingDescriptorNames',
      'condition_descriptors: conditionDescriptorPayload',
      'condition_descriptor_required_ids: requiredDescriptorIds',
      'mergedAttributes.condition_descriptors = conditionDescriptorPayload',
      'mergedAttributes.condition_descriptors = null',
      'matchDescriptorValueId',
      'Missing required eBay condition details',
      'conditionDescriptorDefs={conditionDescriptorDefs}',
      'conditionDescriptorValues={conditionDescriptorValues}',
      'conditionDescriptorInfo={conditionDescriptorInfo}',
      'onDescriptorValueChange={handleDescriptorValueChange}',
      'onDescriptorInfoChange={handleDescriptorInfoChange}',
      'missingDescriptorNames={missingDescriptorNames}',
      "matchedConditionDescriptorId !== '2750'",
      'persistedDescriptors.condition_id'
    ]) {
      assert.ok(source.includes(token), `ListingCopyModal.jsx must include ${token}`);
    }
    assert.ok(
      source.includes('if (conditionDescriptorDefs.length > 0 && missingDescriptorNames.length > 0)'),
      'publish must be blocked before any network call when required descriptors are missing'
    );
    assert.ok(
      source.includes('previousId && previousId !== matchedConditionDescriptorId'),
      'descriptor maps must only clear when the previous condition id is non-empty and differs'
    );
  });

  test('ListingDetailsForm renders the compact descriptor sub-form with responsive safety', () => {
    const source = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    for (const token of [
      'conditionDescriptorDefs = []',
      'conditionDescriptorValues',
      'conditionDescriptorInfo',
      'onDescriptorValueChange',
      'onDescriptorInfoChange',
      'missingDescriptorNames = []',
      'hasConditionDescriptors',
      'bg-slate-950/70 border border-slate-800',
      'eBay Condition Details',
      'mode === \'FREE_TEXT\'',
      "cardinality === 'MULTI'",
      'maxLength={def?.max_length || 64}',
      'multiple={isMulti}',
      'Required eBay condition details missing:',
      'eBay condition details are ready and will be sent with the listing.',
      '!hasConditionDescriptors',
      'min-w-0 break-words'
    ]) {
      assert.ok(source.includes(token), `ListingDetailsForm.jsx must include ${token}`);
    }
  });

  test('ListingDetailsForm renders dynamic policy options and policy badges', () => {
    const source = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    for (const token of [
      'conditionPolicyMessage',
      'categoryConditions',
      'onApplyPolicyCondition',
      'buildConditionPolicyOptions',
      'matchConditionOption',
      'pickAllowedConditionLabel',
      'policy_not_required',
      'has no condition restrictions. Using standard condition options.',
      'min-w-0 break-words',
      'eBay may require card or coin condition descriptors'
    ]) {
      assert.ok(source.includes(token), `ListingDetailsForm.jsx must include ${token}`);
    }
    assert.ok(source.includes('conditionOptionLabels.map(c => <option key={c} value={c}>{c}</option>)'));
  });

  test('tokenHelper trading-card fallback uses leaf category 261328, not non-leaf 213', () => {
    const source = readOutpostFile('functions/api/ebay/tokenHelper.js');
    assert.ok(source.includes("categoryId = '261328';"));
    assert.equal(source.includes("categoryId = '213';"), false);
  });

  test('no React hook runs after an early return null in modal components (React #310 guard)', () => {
    const hookPattern = /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Reducer|Context)\s*\(/;
    const earlyReturnPattern = /^ {2}if\s*\(.*\)\s*return null;\s*$/;
    const files = [
      'src/components/ListingCopyModal.jsx',
      'src/components/listing/ListingDetailsForm.jsx',
      'src/components/listing/EbayIntelligenceDrawer.jsx'
    ];
    const offenders = [];
    for (const relativePath of files) {
      const lines = readOutpostFile(relativePath).split(/\r?\n/);
      const earlyReturnIndex = lines.findIndex(line => earlyReturnPattern.test(line));
      if (earlyReturnIndex === -1) continue;
      for (let i = earlyReturnIndex + 1; i < lines.length; i++) {
        if (hookPattern.test(lines[i])) {
          offenders.push(`${relativePath}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `Hooks after early return null cause React error #310:\n${offenders.join('\n')}`);

    // Explicit ordering guard for the policyOptions useMemo that crashed production.
    const modalLines = readOutpostFile('src/components/ListingCopyModal.jsx').split(/\r?\n/);
    const policyMemoIndex = modalLines.findIndex(line => line.includes('const policyOptions = useMemo('));
    const earlyReturnIndex = modalLines.findIndex(line => /^ {2}if \(!isOpen \|\| !item\) return null;/.test(line));
    assert.ok(policyMemoIndex !== -1, 'policyOptions useMemo must exist');
    assert.ok(earlyReturnIndex !== -1, 'modal early return must exist');
    assert.ok(
      policyMemoIndex < earlyReturnIndex,
      `policyOptions useMemo (line ${policyMemoIndex + 1}) must run before the early return (line ${earlyReturnIndex + 1})`
    );

    // Phase 3b descriptor hooks must also stay above the early return.
    for (const marker of [
      'const matchedPolicyOption = useMemo(',
      'const conditionDescriptorDefs = useMemo(',
      'const conditionDescriptorPayload = useMemo(',
      'descriptorTouchedRef.current.add(id);'
    ]) {
      const markerIndex = modalLines.findIndex(line => line.includes(marker));
      assert.ok(markerIndex !== -1, `ListingCopyModal.jsx must include ${marker}`);
      const isHook = marker.includes('useMemo(');
      if (isHook) {
        assert.ok(
          markerIndex < earlyReturnIndex,
          `${marker} (line ${markerIndex + 1}) must run before the early return (line ${earlyReturnIndex + 1})`
        );
      }
    }
  });

  test('worker registers GET /api/ebay/category-conditions with session auth', () => {
    const source = readOutpostFile('src/worker.js');
    assert.ok(source.includes("import { onRequestGet as ebayCategoryConditionsHandler } from '../functions/api/ebay/category-conditions.js';"));
    assert.ok(source.includes("pattern: '/api/ebay/category-conditions'"));
    assert.ok(source.includes('handler: ebayCategoryConditionsHandler'));
  });

  test('no edited or new file contains an em dash', () => {
    const files = [
      'functions/utils/ebayConditionPolicy.js',
      'functions/utils/ebayAspects.js',
      'functions/utils/guard.js',
      'functions/api/ebay/tokenHelper.js',
      'functions/api/ebay/create-listing.js',
      'functions/api/ebay/category-conditions.js',
      'functions/api/items/enriched.js',
      'src/worker.js',
      'src/utils/auctionApi.js',
      'src/utils/ebayAspectsForm.js',
      'src/utils/ebayEnrichment.js',
      'src/utils/listingFormConfig.js',
      'src/utils/itemFormMapper.js',
      'src/components/ListingCopyModal.jsx',
      'src/components/listing/ListingDetailsForm.jsx',
      'src/components/listing/EbayCategoryPicker.jsx',
      'src/components/listing/EbayAspectFields.jsx',
      'src/components/edit/EditTabFinancials.jsx',
      'src/components/EditItemModal.jsx',
      'functions/utils/itemTypeSchema.js',
      'tests/ebay-category-conditions.test.js',
      'tests/ebay-condition-policy-ui.test.js',
      'tests/ebay-create-listing.test.js',
      'tests/ebay-publish-aspects.test.js',
      'tests/ebay-aspects-form.test.js',
      'tests/listing-form-config-category.test.js',
      'tests/ebay-phase2c-inventory-writes.test.js'
    ];
    const offenders = files.filter(relativePath => readOutpostFile(relativePath).includes('\u2014'));
    assert.deepEqual(offenders, []);
  });

  test('category-driven aspect wiring: one descriptor UI, non-destructive category switch, guarded aspects', () => {
    const modal = readOutpostFile('src/components/ListingCopyModal.jsx');
    const details = readOutpostFile('src/components/listing/ListingDetailsForm.jsx');
    const editFin = readOutpostFile('src/components/edit/EditTabFinancials.jsx');
    const editFooter = readOutpostFile('src/components/edit/EditModalFooter.jsx');
    const editDetails = readOutpostFile('src/components/edit/EditTabDetails.jsx');

    // Descriptor UI stays in one place only.
    assert.ok(modal.includes('conditionDescriptorDefs'));
    assert.ok(details.includes('conditionDescriptorDefs'));
    assert.equal(editFin.includes('conditionDescriptorDefs'), false);
    assert.equal(editDetails.includes('conditionDescriptorDefs'), false);

    // Category picker and aspect block live in the main form modal.
    assert.ok(details.includes('<EbayCategoryPicker'));
    assert.ok(details.includes('<EbayAspectFields'));
    assert.ok(modal.includes('fetchEbayTaxonomyAspects('));
    assert.ok(modal.includes('fetchEbayTaxonomySuggest('));
    assert.ok(modal.includes('aspectTouchedRef.current.add(cleanName)'));

    // Option A: sole publish/creator CTA lives in EditModalFooter, not inline in EditTabFinancials.
    assert.equal(editFin.includes('createEbayListingApi'), false);
    assert.ok(editFooter.includes('getEbayPublishAction'));
    assert.ok(editFooter.includes('Open Multi-Channel Listing Creator'));

    // Category switch handler only sets id + path.
    const switchMatch = modal.match(/const handleChangeCategory = \(categoryId, categoryPath = ''\) => \{([\s\S]*?)\n  \};/);
    assert.ok(switchMatch, 'handleChangeCategory must exist');
    const switchBody = switchMatch[1];
    assert.ok(switchBody.includes('setEbayCategoryId('));
    assert.ok(switchBody.includes('setEbayCategoryPath('));
    for (const forbidden of ['setPulledImageUrl', 'setPulledImages', 'setSpecs', 'setTargetNet', 'setSize', 'quantity']) {
      assert.equal(switchBody.includes(forbidden), false, `category switch must not touch ${forbidden}`);
    }

    // Aspect fetch effect must not touch price, quantity, shipping, or photos.
    const aspectEffectMatch = modal.match(/\/\/ Category-aware eBay Item Specifics[\s\S]*?\}, \[isOpen, ebayCategoryId, item\?\.id\]\);/);
    assert.ok(aspectEffectMatch, 'aspect fetch effect must exist');
    for (const forbidden of ['setPulledImageUrl', 'setPulledImages', 'setTargetNet', 'buyer_shipping_cost', 'shippingPolicy', 'setSize', 'quantity']) {
      assert.equal(aspectEffectMatch[0].includes(forbidden), false, `aspect effect must not touch ${forbidden}`);
    }
    assert.ok(aspectEffectMatch[0].includes('aspectTouchedRef.current.has(name)'), 'aspect prefill must honor the touch guard');

    // Save path must never rewrite user specs or description text with aspects.
    const saveMatch = modal.match(/const handleSaveItem = async \(\) => \{([\s\S]*?)\n  \};/);
    assert.ok(saveMatch, 'handleSaveItem must exist');
    assert.equal(saveMatch[1].includes('setSpecs('), false, 'save must not rewrite the specs textarea');
    assert.equal(saveMatch[1].includes('mergeAspectsIntoSpecsText'), false, 'save must not merge aspects into specs');
    assert.ok(saveMatch[1].includes('specs: specs?.trim() || null'), 'save must persist the user specs text verbatim');
    assert.equal(modal.includes('mergeAspectsIntoSpecsText'), false, 'the modal must not import a specs merge helper');
    assert.ok(modal.includes('aspects: aspectDefs.length > 0 ? sanitizeAspectValues(aspectDefs, aspectValues) : undefined'));

    // Multi-select aspects must render a real multi-select control.
    const aspectFields = readOutpostFile('src/components/listing/EbayAspectFields.jsx');
    assert.ok(aspectFields.includes('isMultiSelectAspect(def)'));
    assert.ok(aspectFields.includes('multiple={isMulti}'));
    assert.ok(aspectFields.includes('Array.from(e.target.selectedOptions || []).map(o => o.value)'));
  });
});
