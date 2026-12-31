import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { createServer } from 'vite';

import {
  resolveOutpostComparableAspects,
  getStructuredAspectFieldValue,
  CANONICAL_ASPECT_NAME_BY_FIELD
} from '../functions/utils/ebayAspects.js';
import {
  buildOutpostComparableState,
  buildPullPreview,
  buildPushPreview,
  previewUndoOperation,
  INVENTORY_DESCRIPTION_MAX_CHARS
} from '../functions/utils/syncPreview.js';
import {
  normalizeAspectKeyAlias,
  valuesEqualNormalized
} from '../functions/utils/syncSnapshot.js';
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

describe('Bug 1: SyncDiffModal checkbox event isolation and footer count', () => {
  test('SyncDiffModal stops click propagation on portal root and checkboxes; EditItemModal guards backdrop target', () => {
    const modalSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/sync/SyncDiffModal.jsx'), 'utf8');
    const editSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/EditItemModal.jsx'), 'utf8');

    // Portal root div must stop React synthetic click events from bubbling to parent modal backdrops
    assert.match(
      modalSrc,
      /role="dialog"[\s\S]{0,200}onClick=\{\(e\)\s*=>\s*e\.stopPropagation\(\)\}/,
      'SyncDiffModal dialog root must stopPropagation on click'
    );

    // Checkbox input must stopPropagation on click without preventing default onChange toggle
    const cbIdx = modalSrc.indexOf('type="checkbox"');
    assert.ok(cbIdx > -1, 'Expected field checkbox input in SyncDiffModal');
    const cbStart = modalSrc.lastIndexOf('<input', cbIdx);
    const cbEnd = modalSrc.indexOf('/>', cbIdx);
    assert.ok(cbStart > -1 && cbEnd > cbIdx, 'Expected complete checkbox input tag');
    const checkboxTag = modalSrc.slice(cbStart, cbEnd + 2);
    assert.match(checkboxTag, /onClick=\{\(e\)\s*=>\s*e\.stopPropagation\(\)\}/);
    assert.match(checkboxTag, /onChange=\{\(\)\s*=>\s*toggleField\(f\.field\)\}/);
    assert.doesNotMatch(checkboxTag, /preventDefault/);

    // EditItemModal backdrop must only close when the backdrop itself is clicked
    assert.match(
      editSrc,
      /onClick=\{\(e\)\s*=>\s*\{\s*if\s*\(e\.target\s*===\s*e\.currentTarget\)\s*handleClose\(\);\s*\}\}/,
      'EditItemModal backdrop must check e.target === e.currentTarget'
    );

    // Verify zero em dashes in touched source files
    for (const rel of [
      'src/components/sync/SyncDiffModal.jsx',
      'src/components/EditItemModal.jsx',
      'functions/utils/ebayAspects.js',
      'functions/utils/syncPreview.js',
      'functions/utils/syncSnapshot.js'
    ]) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
    }
  });

  test('SyncDiffModal SSR renders field checkboxes and exact Pull N field(s) footer label', async () => {
    const vite = await createServer({
      root: outpostRoot,
      configFile: false,
      logLevel: 'error',
      server: { middlewareMode: true, ws: false },
      appType: 'custom'
    });
    try {
      const { SyncDiffModal } = await vite.ssrLoadModule('/src/components/sync/SyncDiffModal.jsx');
      const basePreview = {
        direction: 'pull',
        ebay_listing_id: '336900000001',
        title: 'Signed Jersey',
        preview_token: 'tok_test',
        blocked_by_duplicate: false,
        changed_fields: [
          {
            field: 'aspects',
            label: 'Item Specifics (Aspects)',
            ownership: 'shared',
            outpost_value: { Inscription: ['SC 88, 90'] },
            ebay_value: { Inscription: ['SC 88, 90'], Year: ['2025'] },
            changed: true,
            default_selected: false,
            protected: false,
            conflict: false,
            risk_flags: []
          },
          {
            field: 'image_urls',
            label: 'Photos',
            ownership: 'shared',
            outpost_value: ['https://i.ebayimg.com/images/g/A/s-l1600.jpg'],
            ebay_value: ['https://i.ebayimg.com/images/g/A/s-l1600.jpg', 'https://i.ebayimg.com/images/g/B/s-l1600.jpg'],
            changed: true,
            default_selected: false,
            protected: false,
            conflict: false,
            risk_flags: []
          }
        ],
        unchanged_fields: [],
        protected_fields: [],
        selected_fields_default: []
      };

      const html0 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: basePreview,
        onClose: () => {}
      }));
      assert.match(html0, /aria-label="Select Item Specifics \(Aspects\)"/);
      assert.match(html0, /aria-label="Select Photos"/);
      assert.match(html0, /Pull 0 fields from eBay/);
      // Matching Inscription is NOT flagged as diff; only Year differs in changed-only mode
      assert.match(html0, /1(?:<!-- -->)? changed/);
      assert.match(html0, /Show all (?:<!-- -->)?2(?:<!-- -->)? aspects/);
      assert.doesNotMatch(html0, /Inscription/);

      // When all aspects match, AspectsDiffView renders SC 88, 90 with 0 changed and no (empty)
      const htmlMatched = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: {
          ...basePreview,
          changed_fields: [
            {
              ...basePreview.changed_fields[0],
              ebay_value: { Inscription: ['SC 88, 90'] }
            }
          ]
        },
        onClose: () => {}
      }));
      assert.match(htmlMatched, /SC 88, 90/);
      assert.match(htmlMatched, /0(?:<!-- -->)? changed/);
      assert.doesNotMatch(htmlMatched, />\(empty\)</);

      const html1 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: { ...basePreview, selected_fields_default: ['aspects'] },
        onClose: () => {}
      }));
      assert.match(html1, /Pull 1 field from eBay/);

      const html2 = renderToString(React.createElement(SyncDiffModal, {
        isOpen: true,
        item: { id: 'item-1', item_name: 'Signed Jersey', ebay_listing_id: '336900000001' },
        direction: 'pull',
        initialPreview: { ...basePreview, selected_fields_default: ['aspects', 'image_urls'] },
        onClose: () => {}
      }));
      assert.match(html2, /Pull 2 fields from eBay/);
    } finally {
      await vite.close();
    }
  });

  test('synthetic event bubbling contract: stopPropagation prevents parent backdrop close', () => {
    let parentClosed = false;
    const fakeEvent = {
      stopped: false,
      stopPropagation() { this.stopped = true; }
    };
    const modalRootOnClick = (e) => e.stopPropagation();
    const parentBackdropOnClick = (e) => {
      if (!e.stopped) parentClosed = true;
    };
    modalRootOnClick(fakeEvent);
    parentBackdropOnClick(fakeEvent);
    assert.equal(fakeEvent.stopped, true);
    assert.equal(parentClosed, false);

    // EditItemModal backdrop guard: click originating inside a portal child has target !== currentTarget
    let editClosed = false;
    const editBackdropOnClick = (e) => {
      if (e.target === e.currentTarget) editClosed = true;
    };
    editBackdropOnClick({ target: { tagName: 'INPUT' }, currentTarget: { tagName: 'DIV' } });
    assert.equal(editClosed, false);
    const sameNode = { tagName: 'DIV' };
    editBackdropOnClick({ target: sameNode, currentTarget: sameNode });
    assert.equal(editClosed, true);
  });
});

describe('Bug 2: Structured Outpost profile fields merge into canonical Aspects diff', () => {
  test('resolveOutpostComparableAspects merges inscription and profile fields while letting explicit ebay_aspects win', () => {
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

  test('normalizeAspectKeyAlias and valuesEqualNormalized match Autograph Inscription and other aliases', () => {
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

  test('buildPullPreview does NOT flag Inscription as (empty) or changed when attributes.inscription matches eBay Live', async () => {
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

  test('previewUndoOperation for aspects pull compares stored ebay_aspects without false conflict on derived fields', async () => {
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
