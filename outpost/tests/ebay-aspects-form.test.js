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
    assert.equal(resolveAspectValueFromItem('Brand', { ...state, isCustomJersey: true }), '');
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

// --- Merged from pull-ebay-checkbox-and-inscription-diff.test.js (Bug 2) ---
import { test as insTest } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveOutpostComparableAspects, getStructuredAspectFieldValue, CANONICAL_ASPECT_NAME_BY_FIELD } from '../functions/utils/ebayAspects.js';
import { buildOutpostComparableState, buildPullPreview, buildPushPreview, previewUndoOperation, INVENTORY_DESCRIPTION_MAX_CHARS } from '../functions/utils/syncPreview.js';
import { normalizeAspectKeyAlias, valuesEqualNormalized } from '../functions/utils/syncSnapshot.js';
import { SYNC_OPERATIONS } from '../functions/utils/syncModel.js';
import { writeSyncAudit } from '../functions/utils/syncAudit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');

const USER_ID = 'usr-pull-fix-1';
const JWT_SECRET = 'test-jwt-secret-pull-fix-32-bytes-minimum!!';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(auctionSchema);
  db.prepare(`
    INSERT INTO users (id, email, password_hash, name, role, created_at)
    VALUES (?, 'jon@techtrekgt.test', 'salt:hash', 'Jon', 'admin', datetime('now'))
  `).run(USER_ID);
  db.prepare(`
    INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total)
    VALUES ('inv-pf-1', ?, 'INV-PF-01', 100.0)
  `).run(USER_ID);
  return {
    _raw: db,
    prepare(sql) {
      let params = [];
      return {
        bind(...p) { params = p; return this; },
        async first() { return db.prepare(sql).get(...params) || null; },
        async all() { return { results: db.prepare(sql).all(...params) }; },
        async run() {
          const info = db.prepare(sql).run(...params);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
}


describe('Bug 2: Structured Outpost profile fields merge into canonical Aspects diff', () => {
  insTest('resolveOutpostComparableAspects merges inscription and profile fields while letting explicit ebay_aspects win', () => {
    const item = {
      athlete_person: 'CeeDee Lamb',
      sport_genre: 'Football',
      authenticator: 'JSA',
      cert_number: 'WA123456',
      brand: 'Nike'
    };
    const attrs = {
      inscription: 'SC 88, 90',
      team_or_band: 'Dallas Cowboys',
      size: 'XL',
      color: 'White',
      jersey_number: '88',
      card_set: 'Prizm',
      card_year: '2024',
      card_number: '101',
      parallel_serial: '/99',
      ebay_aspects: {
        Player: ['Explicit Player Override'],
        'Autograph Authentication': ['James Spence Authentication (JSA)'],
        Features: ['Authenticated']
      }
    };

    const resolved = resolveOutpostComparableAspects(item, attrs);
    assert.deepEqual(resolved.Inscription, ['SC 88, 90']);
    assert.deepEqual(resolved.Team, ['Dallas Cowboys']);
    assert.deepEqual(resolved.Sport, ['Football']);
    assert.deepEqual(resolved['Certification Number'], ['WA123456']);
    assert.deepEqual(resolved.Size, ['XL']);
    assert.deepEqual(resolved.Color, ['White']);
    assert.deepEqual(resolved.Brand, ['Nike']);
    assert.deepEqual(resolved['Jersey Number'], ['88']);
    assert.deepEqual(resolved['Card Set'], ['Prizm']);
    assert.deepEqual(resolved.Season, ['2024']);
    assert.deepEqual(resolved['Card Number'], ['101']);
    assert.deepEqual(resolved['Parallel/Variety'], ['/99']);
    assert.deepEqual(resolved.Features, ['Authenticated']);

    // Explicit alias key "Player" must win and must NOT duplicate "Player/Athlete"
    assert.deepEqual(resolved.Player, ['Explicit Player Override']);
    assert.equal(Object.prototype.hasOwnProperty.call(resolved, 'Player/Athlete'), false);

    // Explicit Inscription overrides attributes.inscription
    const overridden = resolveOutpostComparableAspects(item, {
      inscription: 'SC 88, 90',
      ebay_aspects: { Inscription: ['HOF 2030'] }
    });
    assert.deepEqual(overridden.Inscription, ['HOF 2030']);

    // Custom jersey / pickguard guitar omits Brand when not explicit
    assert.equal(
      getStructuredAspectFieldValue('brand', { brand: 'Nike' }, { is_custom_jersey: true }),
      ''
    );
    assert.ok(CANONICAL_ASPECT_NAME_BY_FIELD.inscription === 'Inscription');
  });

  insTest('normalizeAspectKeyAlias and valuesEqualNormalized match Autograph Inscription and other aliases', () => {
    assert.equal(normalizeAspectKeyAlias('Autograph Inscription'), 'inscription');
    assert.equal(normalizeAspectKeyAlias('Sports Team'), 'team');
    assert.equal(normalizeAspectKeyAlias('Signer'), 'player/athlete');
    assert.equal(normalizeAspectKeyAlias('Authentication Number'), 'certification number');
    assert.equal(normalizeAspectKeyAlias('Apparel Size'), 'size');
    assert.equal(normalizeAspectKeyAlias('Colour'), 'color');
    assert.equal(normalizeAspectKeyAlias('Card #'), 'card number');

    assert.equal(
      valuesEqualNormalized(
        'aspects',
        { Inscription: ['SC 88, 90'], Team: ['Dallas Cowboys'] },
        { 'Autograph Inscription': ['SC 88, 90'], 'Sports Team': ['Dallas Cowboys'] }
      ),
      true
    );
  });

  insTest('buildPullPreview does NOT flag Inscription as (empty) or changed when attributes.inscription matches eBay Live', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const attrs = {
      ebay_title: 'CeeDee Lamb Signed Jersey SC 88, 90 JSA',
      ebay_description: '<p>Signed jersey</p>',
      inscription: 'SC 88, 90',
      team_or_band: 'Dallas Cowboys',
      ebay_aspects: {
        'Player/Athlete': ['CeeDee Lamb'],
        'Autograph Authentication': ['JSA']
      },
      category_id: '27269'
    };
    const item = {
      id: 'item-ins-1',
      sku: 'OP-INS-1',
      item_name: 'CeeDee Lamb Signed Jersey',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336900000111',
      ebay_offer_id: '426900000111',
      ebay_inventory_sku: 'OP-INS-1',
      current_list_price: 250,
      min_sell_price: 150,
      unit_price: 100,
      true_total_cost: 110,
      quantity: 1,
      item_condition: 'USED_EXCELLENT',
      athlete_person: 'CeeDee Lamb',
      sport_genre: 'Football',
      authenticator: 'JSA',
      cert_number: 'WA123456',
      attributes: JSON.stringify(attrs)
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        min_sell_price, unit_price, true_total_cost, quantity, item_condition,
        athlete_person, sport_genre, authenticator, cert_number, attributes
      ) VALUES (?, ?, 'inv-pf-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, USER_ID, item.sku, item.item_name, item.status, item.listing_status,
      item.ebay_listing_id, item.ebay_offer_id, item.ebay_inventory_sku, item.current_list_price,
      item.min_sell_price, item.unit_price, item.true_total_cost, item.quantity, item.item_condition,
      item.athlete_person, item.sport_genre, item.authenticator, item.cert_number, item.attributes
    );

    const liveInventory = {
      sku: 'OP-INS-1',
      condition: 'USED_EXCELLENT',
      availability: { shipToLocationAvailability: { quantity: 1 } },
      product: {
        title: attrs.ebay_title,
        description: attrs.ebay_description,
        imageUrls: ['https://i.ebayimg.com/images/g/INS1/s-l1600.jpg'],
        aspects: {
          'Player/Athlete': ['CeeDee Lamb'],
          'Autograph Authentication': ['James Spence Authentication (JSA)'],
          Inscription: ['SC 88, 90'],
          Team: ['Dallas Cowboys'],
          Sport: ['Football'],
          'Certification Number': ['WA123456']
        }
      }
    };
    const liveOffer = {
      offerId: '426900000111',
      sku: 'OP-INS-1',
      status: 'PUBLISHED',
      availableQuantity: 1,
      categoryId: '27269',
      listingDescription: attrs.ebay_description,
      pricingSummary: { price: { value: '250.00', currency: 'USD' } },
      listing: { listingId: '336900000111', listingStatus: 'ACTIVE', soldQuantity: 0 }
    };

    const preview = await buildPullPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer
    });

    assert.equal(preview.changed_fields.some(f => f.field === 'aspects'), false, 'Matching inscription/profile aspects must not flag a diff');
    const unchangedAspects = preview.unchanged_fields.find(f => f.field === 'aspects');
    assert.ok(unchangedAspects);
    assert.deepEqual(unchangedAspects.outpost_value.Inscription, ['SC 88, 90']);

    // When another aspect genuinely differs, Inscription still populates Outpost side (never empty)
    const liveWithExtra = {
      ...liveInventory,
      product: {
        ...liveInventory.product,
        aspects: { ...liveInventory.product.aspects, 'Original/Reprint': ['Original'] }
      }
    };
    const diffPreview = await buildPullPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item,
      liveInventory: liveWithExtra,
      liveOffer
    });
    const changedAspects = diffPreview.changed_fields.find(f => f.field === 'aspects');
    assert.ok(changedAspects, 'Genuine extra aspect on eBay must still surface as changed');
    assert.deepEqual(changedAspects.outpost_value.Inscription, ['SC 88, 90']);
    assert.deepEqual(changedAspects.ebay_value.Inscription, ['SC 88, 90']);

    // Push guards remain intact: photos stay default-unchecked on implicit push and >4000 char description flags skip
    const longDesc = `<p>${'A'.repeat(INVENTORY_DESCRIPTION_MAX_CHARS + 50)}</p>`;
    const pushItem = { ...item, attributes: JSON.stringify({ ...attrs, ebay_description: longDesc }) };
    const pushPreview = await buildPushPreview({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      item: pushItem,
      liveInventory,
      liveOffer
    });
    assert.equal(pushPreview.inventory_description_skipped, true);
    assert.equal(pushPreview.selected_fields_default.includes('image_urls'), false);
    assert.deepEqual(buildOutpostComparableState(item, attrs).aspects.Inscription, ['SC 88, 90']);
  });

  insTest('previewUndoOperation for aspects pull compares stored ebay_aspects without false conflict on derived fields', async () => {
    const db = createMockD1();
    const env = { DB: db, JWT_SECRET };
    const storedAfter = { 'Player/Athlete': ['CeeDee Lamb'] };
    const item = {
      id: 'item-undo-asp-1',
      sku: 'OP-UNDO-1',
      item_name: 'Signed Photo',
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: '336900000222',
      ebay_offer_id: '426900000222',
      ebay_inventory_sku: 'OP-UNDO-1',
      authenticator: 'JSA',
      attributes: JSON.stringify({ inscription: 'SC 88, 90', ebay_aspects: storedAfter })
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, authenticator, attributes
      ) VALUES (?, ?, 'inv-pf-1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, USER_ID, item.sku, item.item_name, item.status, item.listing_status,
      item.ebay_listing_id, item.ebay_offer_id, item.ebay_inventory_sku, item.authenticator, item.attributes
    );

    await writeSyncAudit(env, {
      operation_id: 'pull_test_asp_1',
      phase: 'single',
      user_id: USER_ID,
      item,
      actor: 'jon_ui',
      operation: SYNC_OPERATIONS.PULL_FROM_EBAY,
      direction: 'ebay_to_outpost',
      route: '/api/ebay/sync-apply',
      ebay_listing_id: item.ebay_listing_id,
      ebay_offer_id: item.ebay_offer_id,
      ebay_inventory_sku: item.ebay_inventory_sku,
      changes: [{ field: 'aspects', before: {}, after: storedAfter }],
      result: 'applied',
      reversible: true
    });

    const undoPreview = await previewUndoOperation({
      env,
      userId: USER_ID,
      actor: 'jon_ui',
      operationId: 'pull_test_asp_1'
    });
    assert.equal(undoPreview.ok, true, 'Undo preview must not false-conflict on derived structured profile fields');
    assert.equal(undoPreview.mode, 'outpost_restore');
  });
});
