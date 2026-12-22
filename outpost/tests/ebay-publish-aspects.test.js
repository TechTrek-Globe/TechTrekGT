import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ASPECT_TO_ITEM_FIELD,
  normalizeExplicitAspects,
  mergeAspectsWithDerived,
  findMissingRequiredAspects,
  resolveAspectFieldForName,
  normalizeAspectKey
} from '../functions/utils/ebayAspects.js';

describe('Server eBay aspect helpers', () => {
  it('normalizes an object map, drops empties, and trims values', () => {
    const out = normalizeExplicitAspects({
      'Player/Athlete': '  Ronald Acuna Jr. ',
      Team: [' Atlanta Braves ', '', 'Atlanta Braves'],
      Empty: '   ',
      'Null Value': null
    });
    assert.deepEqual(out, {
      'Player/Athlete': ['Ronald Acuna Jr.'],
      Team: ['Atlanta Braves']
    });
  });

  it('accepts an array of { name, value } entries', () => {
    const out = normalizeExplicitAspects([
      { name: 'Season', value: '2023' },
      { name: 'Card Number', value: 150 },
      { name: '', value: 'ignored' }
    ]);
    assert.deepEqual(out, { Season: ['2023'], 'Card Number': ['150'] });
  });

  it('caps over-long names and values and ignores non-object input', () => {
    const longName = 'X'.repeat(70);
    const longValue = 'Y'.repeat(90);
    const out = normalizeExplicitAspects({ [longName]: 'ok', Team: longValue, Brand: 'Panini' });
    assert.equal(out[longName], undefined);
    assert.equal(out.Team[0].length, 65);
    assert.deepEqual(out.Brand, ['Panini']);
    assert.deepEqual(normalizeExplicitAspects('nope'), {});
    assert.deepEqual(normalizeExplicitAspects(null), {});
  });

  it('caps values per aspect at 10 entries', () => {
    const many = Array.from({ length: 14 }, (_, i) => `v${i}`);
    const out = normalizeExplicitAspects({ Team: many });
    assert.equal(out.Team.length, 10);
  });

  it('merges explicit aspects over derived heuristics case-insensitively', () => {
    const merged = mergeAspectsWithDerived(
      { Brand: ['Panini'], 'Player/Athlete': ['C.J. Stroud'], Team: ['Texans'] },
      { 'player/athlete': ['Ronald Acuna Jr.'], Team: ['Atlanta Braves'], Size: ['XL'] }
    );
    assert.deepEqual(merged.Brand, ['Panini']);
    assert.equal(merged['Player/Athlete'], undefined);
    assert.deepEqual(merged['player/athlete'], ['Ronald Acuna Jr.']);
    assert.deepEqual(merged.Team, ['Atlanta Braves']);
    assert.deepEqual(merged.Size, ['XL']);
  });

  it('never lets an empty explicit value erase a derived aspect', () => {
    const merged = mergeAspectsWithDerived({ Brand: ['Panini'] }, { Brand: [], Team: '' });
    assert.deepEqual(merged, { Brand: ['Panini'] });
  });

  it('finds missing required aspects case-insensitively', () => {
    const missing = findMissingRequiredAspects(
      ['Player/Athlete', 'Team', 'Season', 'Brand'],
      { 'player/athlete': ['Ronald Acuna Jr.'], team: ['Atlanta Braves'], Brand: [''] }
    );
    assert.deepEqual(missing, ['Season', 'Brand']);
  });

  it('resolves the Outpost field for known aspect names regardless of punctuation', () => {
    assert.equal(resolveAspectFieldForName('Player/Athlete'), 'athlete_person');
    assert.equal(resolveAspectFieldForName('parallel/variety'), 'parallel_serial');
    assert.equal(resolveAspectFieldForName('Professional Grader'), 'authenticator');
    assert.equal(resolveAspectFieldForName('Season'), 'card_year');
    assert.equal(resolveAspectFieldForName('Unknown Aspect'), '');
    assert.equal(normalizeAspectKey('Card #'), 'card');
    assert.ok(ASPECT_TO_ITEM_FIELD.length >= 13);
  });
});
