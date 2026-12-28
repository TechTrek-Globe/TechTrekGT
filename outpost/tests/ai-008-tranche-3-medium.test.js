import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isVagueDimensionValue,
  cleanDimensionValue,
  INK_LOCKED_FIELDS,
  isInkBrandInferredWithoutEvidence,
  checkCategoryFamilyMismatch,
  stripInternalRefsForBuyer,
  normalizeTitleToken,
  normalizeTitleForTokenCompare,
  TITLE_FILLER_TOKENS,
  shouldRequireCoaToken,
  isPullPendingReviewRequired
} from '../src/utils/aiGuardrails.js';
import { stripInternalTrackingNotes } from '../src/utils/ebayTemplate.js';
import { buildIdentityOnlyCompsQuery, isSiblingCompLeakage } from '../src/utils/compsQuery.js';

test('F14a/F14b: vague dimensions normalized to blank while measured values pass', () => {
  assert.equal(isVagueDimensionValue('Custom Display'), true);
  assert.equal(isVagueDimensionValue('Standard'), true);
  assert.equal(isVagueDimensionValue('Approx 8x10'), true);
  assert.equal(isVagueDimensionValue('N/A'), true);
  assert.equal(cleanDimensionValue('Custom Display'), '');
  assert.equal(cleanDimensionValue('Standard'), '');

  assert.equal(isVagueDimensionValue('16 x 20 in'), false);
  assert.equal(isVagueDimensionValue('8x10'), false);
  assert.equal(cleanDimensionValue('16 x 20 in'), '16 x 20 in');
});

test('F15a/F15b: ink_color and ink_brand locked; no ink brand inference without photo evidence', () => {
  assert.deepEqual(INK_LOCKED_FIELDS, ['ink_color', 'ink_brand']);
  assert.equal(isInkBrandInferredWithoutEvidence('Sharpie', {}, false), true);
  assert.equal(isInkBrandInferredWithoutEvidence('Sharpie', { ink_brand: 'Sharpie' }, true), false);
  assert.equal(isInkBrandInferredWithoutEvidence('', {}, false), false);
});

test('F16a: category family mismatch returns advisory suggestion without mutation', () => {
  const res = checkCategoryFamilyMismatch({
    item: { item_subtype: 'CD Insert', sport_genre: 'Alternative Rock' },
    attrs: { band: 'Coldplay' },
    categoryId: '27264',
    categoryName: 'Sports Mem, Cards & Fan Shop > Autographs'
  });
  assert.equal(res.mismatch, true);
  assert.equal(res.code, 'CATEGORY_FAMILY_MISMATCH');
  assert.equal(res.current_family, 'sports_memorabilia');
  assert.equal(res.expected_family, 'music_entertainment');
  assert.ok(res.suggestion.includes('music_entertainment'));
});

test('F17a: internal Pristine Lot/invoice/bin/SKU refs stripped while preserving cert number', () => {
  const raw = 'Pristine Lot #12862710 · Item #8183938 · Inv #991 · Bin A4 · SKU OP-261023-JMXA · Cert #AB12345';
  const cleaned = stripInternalRefsForBuyer(raw);
  assert.equal(cleaned.includes('12862710'), false);
  assert.equal(cleaned.includes('8183938'), false);
  assert.equal(cleaned.includes('991'), false);
  assert.equal(cleaned.includes('Bin A4'), false);
  assert.equal(cleaned.includes('OP-261023-JMXA'), false);
  assert.equal(cleaned.includes('AB12345'), true);

  const tplClean = stripInternalTrackingNotes('Pristine Lot #123 · Inv #456 · Bin B2 · Great item');
  assert.equal(tplClean.includes('123'), false);
  assert.equal(tplClean.includes('456'), false);
  assert.equal(tplClean.includes('Bin B2'), false);
  assert.equal(tplClean.includes('Great item'), true);
});

test('F18a: identity-only comps query excludes invoice/lot/SKU/order and sibling certs', () => {
  const item = {
    sku: 'OP-261001-AAAA',
    invoice_id: 'inv-999',
    order_id: '112-9999999',
    athlete_person: 'Ken Griffey Jr',
    team_or_band: 'Mariners',
    item_subtype: 'Baseball',
    authenticator: 'Beckett',
    cert_number: 'BK11111'
  };
  const q = buildIdentityOnlyCompsQuery(item, { pristine_lot: 'LOT8888' });
  assert.ok(q.includes('Ken Griffey Jr'));
  assert.ok(q.includes('Mariners'));
  assert.ok(q.includes('Baseball'));
  assert.ok(q.includes('Beckett'));
  assert.equal(q.includes('inv-999'), false);
  assert.equal(q.includes('LOT8888'), false);
  assert.equal(q.includes('OP-261001-AAAA'), false);
  assert.equal(q.includes('112-9999999'), false);

  assert.equal(isSiblingCompLeakage('Signed ball cert BK22222', { item, siblingCerts: ['BK22222'] }), true);
  assert.equal(isSiblingCompLeakage('Signed ball cert BK11111', { item, siblingCerts: ['BK22222'] }), false);
});

test('F19a/F19b: title token normalization handles ampersands, filler tokens, and COA derivation', () => {
  assert.equal(normalizeTitleToken('&'), 'and');
  assert.equal(normalizeTitleToken('&amp;'), 'and');
  assert.equal(
    normalizeTitleForTokenCompare('Rock & Roll Band Signed CD Insert'),
    normalizeTitleForTokenCompare('Rock and Roll Band Signed CD Insert')
  );
  assert.equal(TITLE_FILLER_TOKENS.has('the'), true);
  assert.equal(TITLE_FILLER_TOKENS.has('rare'), true);
  assert.equal(shouldRequireCoaToken({ auth_type: 'Hologram Only' }), false);
  assert.equal(shouldRequireCoaToken({ auth_type: 'Witnessed' }), true);
});

test('F20b: BottleBuddies OP-261023-JMXA and pending_review items require pull review gate', () => {
  assert.equal(isPullPendingReviewRequired({ sku: 'OP-261023-JMXA' }, {}), true);
  assert.equal(isPullPendingReviewRequired({ sku: 'OP-261023-XXXX', pending_review: true }, {}), true);
  assert.equal(isPullPendingReviewRequired({ sku: 'OP-261023-XXXX' }, {}), false);
});

test('F22a: zero em dashes in Tranche 3 test and compsQuery helper', () => {
  for (const file of ['tests/ai-008-tranche-3-medium.test.js', 'src/utils/compsQuery.js']) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes('\u2014'), false, `${file} must not contain em dash`);
    assert.equal(content.includes('\u2013'), false, `${file} must not contain en dash`);
  }
});
