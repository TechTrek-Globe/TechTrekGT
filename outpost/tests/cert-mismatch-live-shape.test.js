/**
 * Cert identity mismatch regression - live-shaped payloads (OP-261116-PG6L shapes).
 *
 * Shapes mirror a real Sell Inventory item + offer response and a real auction_items row:
 * the stored ebay_aspects map has no cert key (the cert lives only in item.cert_number), so
 * Outpost comparable aspects synthesize "Certification Number" from the structured field.
 * That means a push must never let the aspects patch carry the Outpost cert over the live one.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildPullPreview, buildPushPreview, stripCertNumberAspects } from '../functions/utils/syncPreview.js';

const SECRET = 'test-secret-live-shape-cert-mismatch-1234567890';
const USER_ID = 'usr-live-shape';

const ITEM = {
  id: 'item-443d07ef-8ac3-49d4-b077-b4a49cc291f5',
  user_id: USER_ID,
  sku: 'OP-261116-PG6L',
  item_name: 'Cheech Marin Tommy Chong Signed The Simpsons 11x14 Photo JSA COA CU30123',
  status: 'Listed',
  listing_status: 'Active',
  item_condition: 'Excellent',
  item_type: 'autographed_memorabilia',
  cert_number: 'CU30123',
  cert_verified: 1,
  authenticator: 'JSA',
  athlete_person: 'Cheech Marin & Tommy Chong',
  sport_genre: 'Television & Animation',
  condition_notes: 'Signed 11x14 photo; JSA witness COA included.',
  current_list_price: 69.99,
  quantity: 1,
  ebay_listing_id: '336944967567',
  ebay_offer_id: '426197367011',
  ebay_inventory_sku: 'OP-261116-PG6L',
  ebay_promoted_rate: 0,
  attributes: JSON.stringify({
    ebay_title: 'Cheech Marin Tommy Chong Signed The Simpsons 11x14 Photo JSA COA CU30123',
    ebay_description: '<p>Signed 11x14 photo, JSA witness certification CU30123.</p>',
    // Stored aspects carry no cert key: the cert aspect is derived from item.cert_number.
    ebay_aspects: {
      'Object Type': 'Photograph',
      'Signed by': 'Cheech Marin & Tommy Chong',
      'Autograph Authentication': 'James Spence (JSA)',
      'Original/Reproduction': 'Original',
      'Movie': 'The Simpsons',
      'Country of Origin': 'United States',
      'Signed': 'Yes'
    },
    category_id: '32988',
    size: null,
    image_urls: ['https://i.ebayimg.com/images/g/LiveA/s-l1600.jpg']
  })
};

function livePayload({ liveCert, includeMovieAspect = true, certAspectKey = 'Certification Number' }) {
  const aspects = {
    'Autograph Authentication': ['JSA'],
    'Autograph Format': ['Hollagram'],
    [certAspectKey]: [liveCert],
    'Color': ['Multi-Color'],
    'Country of Origin': ['United States'],
    'Franchise': ['The Simpsons'],
    'Genre': ['Television & Animation'],
    'MPN': ['OP-261116-PG6L'],
    'Object Type': ['Photograph'],
    'Original/Reproduction': ['Original'],
    'Player/Athlete': ['Cheech Marin & Tommy Chong'],
    'Professional Grader': ['JSA'],
    'Signed': ['Yes'],
    'Signed by': ['Cheech Marin & Tommy Chong'],
    'Type': ['11x14 Photo']
  };
  if (includeMovieAspect) aspects['Movie'] = ['The Simpsons'];
  const liveInventory = {
    sku: 'OP-261116-PG6L',
    condition: 'USED_EXCELLENT',
    product: {
      title: `Cheech Marin Tommy Chong Signed The Simpsons 11x14 Photo JSA COA ${liveCert}`,
      description: `<p>Signed 11x14 photo, JSA witness certification ${liveCert}.</p>`,
      aspects,
      imageUrls: ['https://i.ebayimg.com/images/g/LiveA/s-l1600.jpg']
    },
    availability: { shipToLocationAvailability: { quantity: 1 } }
  };
  const liveOffer = {
    offerId: '426197367011',
    sku: 'OP-261116-PG6L',
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    status: 'PUBLISHED',
    categoryId: '32988',
    availableQuantity: 1,
    listingDescription: liveInventory.product.description,
    pricingSummary: { price: { value: '69.99', currency: 'USD' } },
    listing: { listingId: '336944967567', listingStatus: 'ACTIVE', soldQuantity: 0 }
  };
  return { liveInventory, liveOffer };
}

function makeCountingDb() {
  const state = { writes: 0 };
  const db = {
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) { this.binds = args; return this; },
        async first() { if (sql.includes('FROM auction_items')) return ITEM; return null; },
        async all() { return { results: [] }; },
        async run() { state.writes += 1; return { success: true, meta: { changes: 1 } }; }
      };
    },
    async batch(stmts) { state.writes += 1; return Promise.all(stmts.map(s => s.run())); }
  };
  return { db, state };
}

async function previews(options) {
  const { db, state } = makeCountingDb();
  const env = { DB: db, JWT_SECRET: SECRET };
  const { liveInventory, liveOffer } = livePayload(options);
  const args = { env, userId: USER_ID, actor: 'jon_ui', item: ITEM, liveInventory, liveOffer };
  const pull = await buildPullPreview(args);
  const push = await buildPushPreview({ ...args, patch: {} });
  return { pull, push, writes: state.writes };
}

function aspectEntry(aspects, needle) {
  return Object.entries(aspects || {}).find(([k]) => k.trim().toLowerCase() === needle);
}

describe('cert_mismatch on live-shaped payloads - OP-261116-PG6L shapes', () => {
  it('flags CU30123 vs CU30128 on pull and push without mutating either identity fact', async () => {
    const { pull, push, writes } = await previews({ liveCert: 'CU30128' });
    assert.equal(writes, 0, 'preview builders never write to D1');

    for (const preview of [pull, push]) {
      const flag = preview.cert_mismatch;
      assert.ok(flag, `${preview.direction}: cert_mismatch descriptor present`);
      assert.equal(flag.code, 'cert_mismatch');
      assert.equal(flag.field, 'cert_number');
      assert.equal(flag.non_mutating, true);
      assert.equal(flag.default_selected, false);
      assert.equal(flag.outpost_value, 'CU30123');
      assert.equal(flag.ebay_value, 'CU30128');
      assert.ok(
        (preview.conflicts || []).some(c => c.type === 'cert_mismatch' && c.field === 'cert_number' && c.non_mutating === true),
        `${preview.direction}: conflicts carries the non-mutating cert_mismatch row`
      );
    }

    const pullCert = (pull.fields || []).find(f => f.field === 'cert_number');
    assert.ok(pullCert, 'pull diff carries the cert_number row');
    assert.equal(pullCert.conflict, true);
    assert.equal(pullCert.default_selected, false);
    assert.ok((pullCert.risk_flags || []).some(f => f.code === 'cert_mismatch'));
    assert.equal((pull.selected_fields_default || []).includes('cert_number'), false);

    assert.ok((push.warnings || []).some(w => w.code === 'cert_mismatch'));
    assert.ok((push.risk_flags || []).some(f => f.code === 'cert_mismatch'));
    assert.equal((push.fields || []).some(f => f.field === 'cert_number'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(push.proposed_patch || {}, 'cert_number'), false);
  });

  it('locks the cert aspect at the live value and never merges the Outpost cert', async () => {
    // Live is missing the Movie key so a real aspects patch must be proposed.
    const { push } = await previews({ liveCert: 'CU30128', includeMovieAspect: false });

    assert.ok(push.proposed_patch, 'push proposes a patch for the missing Movie aspect');
    const liveCertInMerged = aspectEntry(push.aspects_merged || {}, 'certification number');
    assert.deepEqual(
      liveCertInMerged?.[1],
      ['CU30128'],
      'merged push aspects keep the live cert value'
    );
    assert.equal(
      JSON.stringify(push.aspects_merged || {}).includes('CU30123'),
      false,
      'Outpost CU30123 never reaches the merged aspects sent to eBay'
    );
    assert.equal(
      (push.fields.find(f => f.field === 'aspects')?.meta?.cert_aspect_locked || []).includes('Certification Number'),
      true,
      'push records the locked cert aspect key for the UI'
    );
    assert.equal(Object.prototype.hasOwnProperty.call(push.proposed_patch || {}, 'cert_number'), false);
  });

  it('strips cert aspect keys in every casing and alias form', () => {
    const locked = [];
    const stripped = stripCertNumberAspects({
      'Certification Number': ['CU30123'],
      'certification number': ['CU30123'],
      'Certificate Number': ['CU30123'],
      'Cert Number': ['CU30123'],
      'Cert #': ['CU30123'],
      'Authentication Number': ['CU30123'],
      'Certification': ['CU30123'],
      'Object Type': ['Photograph'],
      'Signed By': ['Cheech Marin & Tommy Chong']
    }, locked);
    assert.deepEqual(Object.keys(stripped), ['Object Type', 'Signed By']);
    assert.equal(locked.length, 7, 'every stripped cert key is reported once');
  });

  it('resolves the live cert number from alias and casing variants', async () => {
    for (const certAspectKey of ['certification number', 'Cert #', 'Authentication Number']) {
      const { db, state } = makeCountingDb();
      const env = { DB: db, JWT_SECRET: SECRET };
      const { liveInventory, liveOffer } = livePayload({ liveCert: 'CU30128', certAspectKey });
      const pull = await buildPullPreview({ env, userId: USER_ID, actor: 'jon_ui', item: ITEM, liveInventory, liveOffer });
      assert.equal(state.writes, 0);
      assert.equal(pull.cert_mismatch?.ebay_value, 'CU30128', `${certAspectKey}: live cert resolved`);
      assert.equal(pull.cert_mismatch?.outpost_value, 'CU30123');
    }
  });

  it('stays silent when both sides hold the same cert number', async () => {
    const { pull, push, writes } = await previews({ liveCert: 'CU30123' });
    assert.equal(writes, 0);
    assert.equal(pull.cert_mismatch, null, 'pull: no flag when certs agree');
    assert.equal(push.cert_mismatch, null, 'push: no flag when certs agree');
    assert.equal((pull.conflicts || []).some(c => c.type === 'cert_mismatch'), false);
    assert.equal((push.conflicts || []).some(c => c.type === 'cert_mismatch'), false);
    assert.equal((push.warnings || []).some(w => w.code === 'cert_mismatch'), false);
    assert.equal(ITEM.cert_number, 'CU30123', 'stored identity fact untouched');
  });
});
