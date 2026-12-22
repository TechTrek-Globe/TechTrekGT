import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ASPECT_TO_ITEM_FIELD,
  normalizeAspectDefs,
  isMultiSelectAspect,
  coerceAspectValue,
  sanitizeAspectValues,
  findMissingRequiredAspects,
  specsLinesToAspectValues,
  normalizeAspectsForPayload,
  resolveAspectFieldForName,
  resolveAspectValueFromItem,
  formatEbayPublishError
} from '../src/utils/ebayAspectsForm.js';

describe('Frontend eBay aspect form helpers', () => {
  it('normalizes defs, dedupes by name, and orders required first', () => {
    const defs = normalizeAspectDefs(
      [{ name: 'Player/Athlete', required: true, mode: 'FREE_TEXT', cardinality: 'SINGLE' }],
      [{ name: 'Team', usage: 'RECOMMENDED', mode: 'SELECTION_ONLY', values: ['Atlanta Braves', ' '] }, { name: 'player/athlete' }]
    );
    assert.equal(defs.length, 2);
    assert.equal(defs[0].name, 'Player/Athlete');
    assert.equal(defs[0].required, true);
    assert.equal(defs[1].name, 'Team');
    assert.deepEqual(defs[1].values, ['Atlanta Braves']);
  });

  it('flags multi-value defs and coerces values', () => {
    assert.equal(isMultiSelectAspect({ cardinality: 'MULTI' }), true);
    assert.equal(isMultiSelectAspect({ cardinality: 'SINGLE' }), false);
    assert.deepEqual(coerceAspectValue({ cardinality: 'MULTI' }, ' a , b '), ['a , b']);
    assert.deepEqual(coerceAspectValue({ cardinality: 'MULTI' }, ['a', ' b ', 'a', '']), ['a', 'b']);
    assert.equal(coerceAspectValue({ cardinality: 'SINGLE' }, ['first', 'second']), 'first');
    assert.equal(coerceAspectValue({ cardinality: 'SINGLE' }, '  x '), 'x');
  });

  it('sanitizes values against known defs only', () => {
    const defs = normalizeAspectDefs([{ name: 'Team' }], [{ name: 'Season' }]);
    const out = sanitizeAspectValues(defs, { Team: 'Atlanta Braves', Season: '   ', Stale: 'drop me' });
    assert.deepEqual(out, { Team: 'Atlanta Braves' });
  });

  it('finds missing required aspects and ignores whitespace', () => {
    const defs = normalizeAspectDefs(
      [{ name: 'Team' }, { name: 'Player/Athlete' }, { name: 'Season' }],
      []
    );
    const missing = findMissingRequiredAspects(defs, { Team: '   ', 'Player/Athlete': ['Ronald Acuna Jr.'], Season: ['2023'] });
    assert.deepEqual(missing, ['Team']);
  });

  it('parses existing specs lines into aspect values without rewriting the specs text', () => {
    const defs = normalizeAspectDefs(
      [{ name: 'Team' }],
      [{ name: 'Player/Athlete' }, { name: 'Categories', cardinality: 'MULTI' }]
    );
    const text = 'Team: Atlanta Braves\nPlayer/Athlete: Ronald Acuna Jr.\nCategories: Sports, Baseball\nObject Type: Card';
    const parsed = specsLinesToAspectValues(defs, text);
    assert.deepEqual(parsed, {
      Team: 'Atlanta Braves',
      'Player/Athlete': 'Ronald Acuna Jr.',
      Categories: ['Sports', 'Baseball']
    });
    assert.equal(text, 'Team: Atlanta Braves\nPlayer/Athlete: Ronald Acuna Jr.\nCategories: Sports, Baseball\nObject Type: Card');
  });

  it('builds the three persisted attributes keys', () => {
    const out = normalizeAspectsForPayload(
      { Team: 'Atlanta Braves', Categories: ['Sports', 'Baseball'], Empty: ' ' },
      ['Team', 'Season']
    );
    assert.deepEqual(out, {
      ebay_aspects: { Team: 'Atlanta Braves', Categories: ['Sports', 'Baseball'] },
      ebay_aspects_schema_v: 1,
      ebay_aspects_required: ['Team', 'Season']
    });
    assert.deepEqual(normalizeAspectsForPayload({}, []), {
      ebay_aspects: null,
      ebay_aspects_schema_v: 1,
      ebay_aspects_required: null
    });
  });

  it('prefills aspect values from item fields including the new alias entries', () => {
    const state = {
      athlete: 'Marcus Smart',
      team_or_band: 'Boston Celtics',
      authenticator: 'JSA',
      cert_number: 'ABC123',
      size: 'XL',
      color: 'Green',
      brand: 'Adidas',
      jersey_number: '36',
      card_set: 'Prizm',
      card_year: '2023',
      card_number: '150',
      parallel_serial: '12/99',
      inscription: 'To Sam',
      specs: ''
    };
    assert.equal(resolveAspectValueFromItem('Player/Athlete', state), 'Marcus Smart');
    assert.equal(resolveAspectValueFromItem('Team', state), 'Boston Celtics');
    assert.equal(resolveAspectValueFromItem('Professional Grader', state), 'JSA');
    assert.equal(resolveAspectValueFromItem('Certification Number', state), 'ABC123');
    assert.equal(resolveAspectValueFromItem('Size', state), 'XL');
    assert.equal(resolveAspectValueFromItem('Color', state), 'Green');
    assert.equal(resolveAspectValueFromItem('Brand', state), 'Adidas');
    assert.equal(resolveAspectValueFromItem('Jersey Number', state), '36');
    assert.equal(resolveAspectValueFromItem('Card Set', state), 'Prizm');
    assert.equal(resolveAspectValueFromItem('Season', state), '2023');
    assert.equal(resolveAspectValueFromItem('Card Number', state), '150');
    assert.equal(resolveAspectValueFromItem('Parallel/Variety', state), '12/99');
    assert.equal(resolveAspectValueFromItem('Inscription', state), 'To Sam');
    assert.equal(resolveAspectValueFromItem('Brand', { ...state, isCustomJersey: true }), 'Unbranded');
    assert.equal(resolveAspectFieldForName('Season'), 'card_year');
    assert.ok(ASPECT_TO_ITEM_FIELD.length >= 13);
  });

  it('prefers existing spec lines over item fields', () => {
    const state = { athlete: 'Fallback Name', specs: 'Player/Athlete: Spec Line Name' };
    assert.equal(resolveAspectValueFromItem('Player/Athlete', state), 'Spec Line Name');
  });

  it('formats verbatim eBay publish errors with errorId and aspect name', () => {
    const lines = formatEbayPublishError({
      message: 'Invalid value for aspect Team',
      code: 'EBAY_PUBLISH_FAILED',
      details: {
        ebayErrors: [
          { errorId: 25002, message: 'Invalid value for aspect Team', longMessage: 'Invalid value for aspect Team. See documentation.', aspectName: 'Team' }
        ]
      }
    });
    assert.deepEqual(lines, [
      'errorId 25002: Invalid value for aspect Team. See documentation. (Aspect: Team)'
    ]);
  });

  it('formats missing aspect and descriptor errors', () => {
    const aspectLines = formatEbayPublishError({ message: 'Missing required eBay item specifics: Team', code: 'EBAY_ASPECTS_REQUIRED', missing: ['Team'] });
    assert.ok(aspectLines.some(line => line.includes('Missing required eBay item specifics: Team')));
    const descriptorLines = formatEbayPublishError({ message: 'Missing required eBay condition details', code: 'EBAY_CONDITION_DESCRIPTORS_REQUIRED', missing_descriptor_ids: ['10001'] });
    assert.ok(descriptorLines.some(line => line.includes('Missing descriptor ids: 10001')));
    assert.deepEqual(formatEbayPublishError(null), ['Failed to publish listing to eBay']);
  });
});
