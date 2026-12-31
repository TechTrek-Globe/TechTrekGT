import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  isControlledSport,
  isControlledLeague,
  isPlaceholderGenreValue,
  cleanGenreValue,
  enforceWriteTimeAspectSemantics,
  detectUnsupportedContainerOrPropClaims,
  deriveEvidencedQuantity,
  validateSignatureLocationForCategory,
  DEFAULT_EXCLUDED_PROPS_NOTE,
  SIGNED_MEDIUM_LOCKED_FIELDS
} from '../src/utils/aiGuardrails.js';
import {
  detectAspectValueCorruption,
  resolveCanonicalAspectKey,
  mergeAspectPrefill,
  splitMultiAspectValues,
  buildPushAspectsPatch
} from '../src/utils/ebayAspectsForm.js';
import {
  resolveOutpostComparableAspects,
  normalizeExplicitAspects,
  resolveEffectiveItemBrand
} from '../functions/utils/ebayAspects.js';
import { getAllowedSignatureLocations } from '../functions/utils/itemTypeSchema.js';
import { snapSignatureLocation } from '../functions/utils/extractionNormalizer.js';
import { generateEbayListingHtml } from '../src/utils/ebayTemplate.js';
import { computeFillBlankPlan } from '../src/utils/itemFormMapper.js';
import { evaluateConditionDescriptionNonPersistence } from '../functions/utils/syncSnapshot.js';
import { buildPushPreview, executePushWrite } from '../functions/utils/syncPreview.js';
import { computePushAvailableBreakdown } from '../functions/api/ebay/reconcile-inventory.js';
import { onRequestPost as createItemPost } from '../functions/api/items/index.js';
import { onRequestPut as updateItemPut } from '../functions/api/items/[id].js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { buildInventoryAspects, buildEbayItemSpecificsList } from '../functions/api/ebay/tokenHelper.js';
import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';

const SECRET = 'test-secret-ai-008-tranche-2-high-1234567890';
const ENC_KEY = 'test-enc-key-ai-008-tranche-2-32-bytes!!!!';

function makeMockDb(seededItem = null, oauthRow = null) {
  let runCalls = 0;
  const queries = [];
  return {
    get runCalls() {
      return runCalls;
    },
    queries,
    prepare(sql) {
      return {
        sql,
        binds: [],
        bind(...args) {
          this.binds = args;
          return this;
        },
        async first() {
          if (sql.includes('FROM users')) {
            return { id: 'usr-1', token_version: 1, suspended: 0 };
          }
          if (sql.includes('FROM auction_items')) return seededItem;
          if (sql.includes('FROM ebay_oauth_tokens')) {
            return oauthRow || {
              user_id: 'usr-1',
              access_token: 'ebay-tok-test',
              refresh_token: 'ebay-ref-test',
              access_token_exp: new Date(Date.now() + 3600_000).toISOString(),
              refresh_token_exp: new Date(Date.now() + 86400_000).toISOString(),
              scopes: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly'
            };
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          runCalls += 1;
          queries.push({ sql, binds: this.binds });
          return { success: true, meta: { changes: 1 } };
        }
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    }
  };
}

function makeEnv(db = makeMockDb()) {
  return {
    DB: db,
    JWT_SECRET: SECRET,
    TOKEN_ENCRYPTION_KEY: ENC_KEY
  };
}

async function makeAuthedRequest(url, method, body) {
  const token = await createToken({ userId: 'usr-1', tv: 1 }, SECRET);
  return new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: `auth_token=${token}`
    },
    body: body ? JSON.stringify(body) : undefined
  });
}

describe('AI-008 Tranche 2: High Guardrails (Issues 7-13)', () => {
  it('F7a: detects collapsed CamelCase aspect corruption and preserves hyphenated values like Black - Raven', () => {
    const s1 = detectAspectValueCorruption('Player', 'MikeSingletary', { recordValue: 'Mike Singletary' });
    assert.equal(s1.length, 1);
    assert.equal(s1[0].reason, 'collapsed_spaces');
    assert.equal(s1[0].suggested_fix, 'Mike Singletary');

    const s2 = detectAspectValueCorruption('Player', 'MoisesBallesteros', { recordValue: '' });
    assert.equal(s2.length, 1);
    assert.equal(s2[0].reason, 'collapsed_camelcase');
    assert.equal(s2[0].suggested_fix, 'Moises Ballesteros');

    const s3 = detectAspectValueCorruption('Type', 'TumblerHugger', { recordValue: '' });
    assert.equal(s3.length, 1);
    assert.equal(s3[0].suggested_fix, 'Tumbler Hugger');

    const validHyphen = detectAspectValueCorruption('Color', 'Black - Raven', { recordValue: 'Black - Raven' });
    assert.equal(validHyphen.length, 0);

    const mangledHyphen = detectAspectValueCorruption('Color', 'Black-Raven', { recordValue: 'Black - Raven' });
    assert.equal(mangledHyphen.length, 1);
    assert.equal(mangledHyphen[0].reason, 'mangled_hyphen');
    assert.equal(mangledHyphen[0].suggested_fix, 'Black - Raven');
  });

  it('F7b: persists Genre: Other clear tombstone across mergeAspectPrefill and resolveOutpostComparableAspects', () => {
    const defs = [
      { name: 'Genre', required: false, mode: 'FREE_TEXT', values: ['Alternative', 'Rock', 'Other'] },
      { name: 'Band', required: false, mode: 'FREE_TEXT', values: [] }
    ];
    const next = mergeAspectPrefill(defs, {
      existing: {},
      itemState: { sport_genre: 'Alternative', team_or_band: 'Coldplay' },
      clearedKeys: new Set(['Genre'])
    });
    assert.equal(next.Genre, undefined);
    assert.equal(next.Band, 'Coldplay');

    const comparable = resolveOutpostComparableAspects(
      { sport_genre: 'Alternative', team_or_band: 'Coldplay' },
      {
        ebay_aspects: { Genre: ['Other'], Band: ['Coldplay'] },
        ebay_aspects_cleared: ['Genre']
      }
    );
    assert.equal(comparable.Genre, undefined);
    assert.deepEqual(comparable.Band, ['Coldplay']);
  });

  it('F7c: Bears helmet uses exact taxonomy Player key and preserves multi-signer spacing', () => {
    const helmetDefs = [
      { name: 'Player', required: true, cardinality: 'MULTI', mode: 'FREE_TEXT', values: ['Mike Singletary', 'Richard Dent'] },
      { name: 'Team', required: false, mode: 'FREE_TEXT', values: ['Chicago Bears'] }
    ];
    const key = resolveCanonicalAspectKey('athlete_person', helmetDefs);
    assert.equal(key, 'Player');

    const split = splitMultiAspectValues('Mike Singletary | Richard Dent', helmetDefs[0].values);
    assert.deepEqual(split, ['Mike Singletary', 'Richard Dent']);

    const patched = buildPushAspectsPatch(
      { Player: ['Mike Singletary', 'Richard Dent'], Team: ['Chicago Bears'] },
      {}
    );
    assert.deepEqual(patched.Player, ['Mike Singletary', 'Richard Dent']);
    assert.equal(patched['Player/Athlete'], undefined);
  });

  it('F7d: buildPushPreview flags ASPECT_VALUE_CORRUPT unchecked and sync-apply rejects with 409', async () => {
    const item = {
      id: 'item-f7d',
      user_id: 'usr-1',
      item_name: 'Mike Singletary Signed Bears Mini Helmet',
      athlete_person: 'Mike Singletary',
      status: 'Listed',
      ebay_listing_id: '123456789012',
      ebay_offer_id: 'off-f7d',
      ebay_inventory_sku: 'SKU-F7D',
      current_list_price: 99.99,
      attributes: JSON.stringify({
        ebay_aspects: { Player: ['MikeSingletary'] }
      })
    };
    const liveInv = {
      sku: 'SKU-F7D',
      condition: 'USED_EXCELLENT',
      product: { title: item.item_name, aspects: { Team: ['Chicago Bears'] } }
    };
    const liveOffer = {
      offerId: 'off-f7d',
      sku: 'SKU-F7D',
      status: 'PUBLISHED',
      pricingSummary: { price: { value: '99.99', currency: 'USD' } },
      listing: { listingId: '123456789012', listingStatus: 'ACTIVE' }
    };
    const preview = await buildPushPreview({
      env: makeEnv(),
      userId: 'usr-1',
      actor: 'jon_ui',
      item,
      liveInventory: liveInv,
      liveOffer,
      patch: { aspects: { Player: ['MikeSingletary'] } },
      selectedFields: ['aspects']
    });
    assert.ok(preview.warnings.some(w => w.code === 'ASPECT_VALUE_CORRUPT'));
    const aspectsField = preview.fields.find(f => f.field === 'aspects');
    assert.equal(aspectsField.default_selected, false);
    assert.equal(aspectsField.meta.corrupt_aspects.length, 1);

    const encAccess = await encryptToken('ebay-tok-test', ENC_KEY);
    const encRefresh = await encryptToken('ebay-ref-test', ENC_KEY);
    const db = makeMockDb(item, {
      user_id: 'usr-1',
      access_token: encAccess,
      refresh_token: encRefresh,
      access_token_exp: new Date(Date.now() + 3600_000).toISOString(),
      refresh_token_exp: new Date(Date.now() + 86400_000).toISOString(),
      scopes: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly'
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/inventory_item/')) return new Response(JSON.stringify(liveInv), { status: 200 });
      if (u.includes('/offer?')) return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      return new Response('{}', { status: 200 });
    };
    try {
      const req = await makeAuthedRequest('https://techtrekgt.com/outpost/api/ebay/sync-apply', 'POST', {
        item_id: item.id,
        direction: 'push',
        preview_token: preview.preview_token,
        selected_fields: ['aspects'],
        patch: { aspects: { Player: ['MikeSingletary'] } }
      });
      const res = await syncApplyPost({ request: req, env: makeEnv(db) });
      assert.equal(res.status, 409);
      const data = await res.json();
      assert.equal(data.code, 'ASPECT_VALUE_CORRUPT');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('F8a: rejects bat stand on baseball and ready-to-hang without evidence; adds default not-included prop note', () => {
    const check = detectUnsupportedContainerOrPropClaims(
      'Includes bat stand and ready to hang hardware',
      { item: { item_name: 'Signed Official MLB Baseball', item_subtype: 'Baseball', category: 'Baseball' } }
    );
    assert.equal(check.ok, false);
    assert.ok(check.violations.some(v => v.code === 'PROP_STAND_TYPE_MISMATCH'));
    assert.ok(check.violations.some(v => v.code === 'READY_TO_HANG_UNVERIFIED'));

    const html = generateEbayListingHtml({
      item_name: 'Signed Official MLB Baseball',
      category: 'Baseball'
    });
    assert.ok(html.includes(DEFAULT_EXCLUDED_PROPS_NOTE));
  });

  it('F8b: quarantines unverified Jewel Case and Pair claims and defaults quantity to 1', () => {
    const qtyRes = deriveEvidencedQuantity({
      proposedQty: 2,
      photoEvidence: {},
      inspectedPhotoTypes: ['front'],
      itemType: 'autographed_music_media',
      title: 'Coldplay CD Insert Pair'
    });
    assert.equal(qtyRes.quantity, 1);
    assert.equal(qtyRes.verified, false);
    assert.equal(qtyRes.warning.code, 'PAIR_OR_QTY_UNVERIFIED');

    const plan = computeFillBlankPlan(
      {
        item_name: 'Coldplay Signed CD Insert',
        category: 'CD / Vinyl',
        item_type: 'autographed_music_media',
        media_format: '',
        included_in_sale: ''
      },
      {
        title: 'Coldplay Signed CD Insert Pair',
        media_format: 'Jewel Case + CD',
        included_in_sale: 'Matching pair in jewel case'
      },
      { coverage: { inspected_photo_types: ['front', 'back'] } }
    );
    assert.equal(plan.patch.media_format, undefined);
    assert.ok(plan.quarantinedFields.some(q => q.reason_code === 'CONTAINER_CLAIM_WITHOUT_EVIDENCE'));
    assert.ok(plan.quarantinedFields.some(q => q.reason_code === 'PAIR_OR_QTY_UNVERIFIED'));
  });

  it('F9a & F9b: separates CONTROLLED_LEAGUES from CONTROLLED_SPORTS (MMA sport, UFC/NFL leagues) and blocks write-time pollution', async () => {
    assert.equal(isControlledSport('MMA'), true);
    assert.equal(isControlledLeague('NFL'), true);
    assert.equal(isControlledSport('NFL'), false);
    assert.equal(isControlledLeague('UFC'), true);
    assert.equal(isControlledSport('UFC'), false);
    assert.equal(isPlaceholderGenreValue('Other'), true);
    assert.equal(cleanGenreValue('Other'), '');
    assert.equal(cleanGenreValue('Alternative Rock'), 'Alternative Rock');

    const bad = enforceWriteTimeAspectSemantics({
      item: { item_name: 'Coldplay Signed CD Insert', sport_genre: 'Alternative' },
      aspects: { Sport: ['NFL'], Team: ['Coldplay'] }
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.blockingErrors.some(e => e.code === 'SEMANTIC_LEAGUE_AS_SPORT'));
    assert.ok(bad.blockingErrors.some(e => e.code === 'SEMANTIC_TEAM_POLLUTION'));

    const mmaOk = enforceWriteTimeAspectSemantics({
      item: { item_name: 'UFC Glove Signed', sport_genre: 'MMA', item_type: 'Autographed Glove' },
      aspects: { Sport: ['MMA'] }
    });
    assert.equal(mmaOk.ok, true);

    const db = makeMockDb();
    const postReq = await makeAuthedRequest('https://techtrekgt.com/outpost/api/items', 'POST', {
      item_name: 'Coldplay Signed CD Insert',
      unit_price: 50,
      ebay_aspects: { Sport: ['NFL'], Team: ['Coldplay'] }
    });
    const postRes = await createItemPost({ request: postReq, env: makeEnv(db) });
    assert.equal(postRes.status, 400);
    const postData = await postRes.json();
    assert.equal(postData.code, 'SEMANTIC_ASPECT_POLLUTION');
    assert.equal(db.runCalls, 0);

    const existingItem = {
      id: 'item-f9a',
      user_id: 'usr-1',
      item_name: 'Coldplay Signed CD Insert',
      status: 'Available',
      attributes: JSON.stringify({})
    };
    const putDb = makeMockDb(existingItem);
    const putReq = await makeAuthedRequest('https://techtrekgt.com/outpost/api/items/item-f9a', 'PUT', {
      ebay_aspects: { Sport: ['UFC'] }
    });
    const putRes = await updateItemPut({ request: putReq, env: makeEnv(putDb), params: { id: 'item-f9a' } });
    assert.equal(putRes.status, 400);
    const putData = await putRes.json();
    assert.equal(putData.code, 'SEMANTIC_ASPECT_POLLUTION');
    assert.equal(putDb.runCalls, 0);
  });

  it('F9c: suppresses Brand on custom jerseys and pickguard guitars and omits placeholder Genre server-side', () => {
    assert.equal(resolveEffectiveItemBrand({ brand: 'Nike' }, { is_custom_jersey: 1 }), '');
    assert.equal(resolveEffectiveItemBrand({ brand: 'Fender' }, { is_pickguard_guitar: 1 }), '');

    const invAspects = buildInventoryAspects({
      brand: 'Nike',
      is_custom_jersey: 1,
      ebay_aspects: { Brand: ['Unbranded'], Genre: ['Other'], Team: ['Atlanta Braves'] }
    });
    assert.equal(invAspects.Brand, undefined);
    assert.equal(invAspects.Genre, undefined);
    assert.deepEqual(invAspects.Team, ['Atlanta Braves']);

    const specifics = buildEbayItemSpecificsList({
      brand: 'Fender',
      is_pickguard_guitar: 1,
      sport: 'Other',
      productType: 'Guitar'
    }, 'SKU-GTR');
    assert.equal(specifics.find(s => s.name === 'Brand'), undefined);
    assert.equal(specifics.find(s => s.name === 'Genre'), undefined);

    const explicitNorm = normalizeExplicitAspects({ Brand: ['Unbranded'], Genre: ['Other'], Color: ['Black - Raven'] });
    assert.equal(explicitNorm.Brand, undefined);
    assert.equal(explicitNorm.Genre, undefined);
    assert.deepEqual(explicitNorm.Color, ['Black - Raven']);
  });

  it('F10a-F10c: restricts Barrel to bats, preserves panel variants, and locks signed medium fields against AI drift', async () => {
    assert.equal(validateSignatureLocationForCategory('Barrel', { category: 'Baseball', itemSubtype: 'Baseball' }).ok, false);
    assert.equal(validateSignatureLocationForCategory('Barrel', { category: 'Baseball Bat', itemSubtype: 'Bat' }).ok, true);
    assert.equal(snapSignatureLocation('Barrel', { category: 'Baseball', itemSubtype: 'Baseball' }), '');
    assert.equal(snapSignatureLocation('Barrel', { category: 'Baseball Bat', itemSubtype: 'Bat' }), 'Barrel');
    assert.equal(snapSignatureLocation('Side Panel', { category: 'Mini Helmet', itemSubtype: 'Mini Helmet' }), 'Side Panel');
    assert.ok(!getAllowedSignatureLocations({ category: 'Baseball' }).includes('Barrel'));
    assert.ok(getAllowedSignatureLocations({ category: 'Baseball Bat' }).includes('Barrel'));
    assert.ok(SIGNED_MEDIUM_LOCKED_FIELDS.includes('signature_location'));

    const plan = computeFillBlankPlan(
      {
        item_name: 'Coldplay Signed CD Insert',
        category: 'CD / Vinyl',
        item_type: 'autographed_music_media',
        signature_location: 'CD Insert',
        media_format: 'CD Insert'
      },
      {
        signature_location: 'Album Cover',
        media_format: 'Vinyl LP Jacket'
      }
    );
    assert.equal(plan.patch.signature_location, undefined);
    assert.equal(plan.patch.media_format, undefined);
    assert.ok(plan.quarantinedFields.some(q => q.reason_code === 'SIGNED_MEDIUM_LOCKED'));

    const existingItem = {
      id: 'item-f10b',
      user_id: 'usr-1',
      item_name: 'Coldplay Signed CD Insert',
      status: 'Available',
      attributes: JSON.stringify({ signature_location: 'CD Insert', media_format: 'CD Insert' })
    };
    const db = makeMockDb(existingItem);
    const putReq = await makeAuthedRequest('https://techtrekgt.com/outpost/api/items/item-f10b', 'PUT', {
      ai_apply_mode: 'fill_blank',
      attributes: { signature_location: 'Album Cover' }
    });
    const putRes = await updateItemPut({ request: putReq, env: makeEnv(db), params: { id: 'item-f10b' } });
    assert.equal(putRes.status, 409);
    const putData = await putRes.json();
    assert.equal(putData.code, 'SIGNED_MEDIUM_LOCKED');
    assert.equal(db.runCalls, 0);
  });

  it('F11a-F11b: reports condition_description non-persistence once with O5 decision metadata', () => {
    const resNew = evaluateConditionDescriptionNonPersistence({
      outpostValue: 'Mint corners',
      ebayValue: '',
      ebayCondition: 'NEW'
    });
    assert.equal(resNew.isNonPersistent, true);
    assert.equal(resNew.reason, 'unsupported_condition_enum');
    assert.equal(resNew.non_persistence_reported_once, true);
    assert.equal(resNew.requires_owner_decision, 'O5');

    const resSnap = evaluateConditionDescriptionNonPersistence({
      outpostValue: 'Clean surface',
      ebayValue: '',
      ebayCondition: 'USED_EXCELLENT',
      outpostHash: 'abc123',
      nonPersistentMeta: {
        outpost_hash: 'abc123',
        reason: 'verified_ebay_write_not_persisted',
        source: 'ebay_readback'
      }
    });
    assert.equal(resSnap.isNonPersistent, true);
    assert.equal(resSnap.non_persistence_reported_once, true);
    assert.equal(resSnap.requires_owner_decision, 'O5');
  });

  it('F12a-F12b: executePushWrite splits Inventory/Offer write phases and reports per-field applied/failed/unpersisted with retry_guidance', async () => {
    const item = {
      id: 'item-f12',
      user_id: 'usr-1',
      item_name: 'Old Title',
      status: 'Listed',
      ebay_listing_id: '999888777666',
      ebay_offer_id: 'off-f12',
      ebay_inventory_sku: 'SKU-F12',
      current_list_price: 100,
      attributes: JSON.stringify({})
    };
    const liveInv = {
      sku: 'SKU-F12',
      condition: 'USED_EXCELLENT',
      product: { title: 'Old Title', aspects: { Team: ['Chicago Bears'] } }
    };
    const liveOffer = {
      offerId: 'off-f12',
      sku: 'SKU-F12',
      status: 'PUBLISHED',
      pricingSummary: { price: { value: '100.00', currency: 'USD' } },
      listing: { listingId: '999888777666', listingStatus: 'ACTIVE' }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = String(init?.method || 'GET').toUpperCase();
      if (u.includes('/inventory_item/') && method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      if ((u.includes('/offer/off-f12') && method === 'PUT') || (u.includes('/bulk_update_price_quantity') && method === 'POST')) {
        return new Response(JSON.stringify({ errors: [{ message: 'Too Many Requests' }] }), { status: 429 });
      }
      if (u.includes('/inventory_item/') && method === 'GET') {
        return new Response(JSON.stringify({
          ...liveInv,
          product: { title: 'New Title', aspects: { Team: ['Chicago Bears'] } }
        }), { status: 200 });
      }
      if (u.includes('/offer?') && method === 'GET') {
        return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    try {
      const res = await executePushWrite({
        env: makeEnv(),
        userId: 'usr-1',
        actor: 'test',
        item,
        accessToken: 'ebay-tok-test',
        liveInventory: liveInv,
        liveOffer,
        ebayListingId: '999888777666',
        ebayOfferId: 'off-f12',
        ebayInventorySku: 'SKU-F12',
        selectedFields: ['title', 'current_list_price'],
        patch: { title: 'New Title', current_list_price: 120 },
        forceSkipTokenVerify: true
      });
      assert.equal(res.ok, true);
      assert.equal(res.status, 'partial');
      assert.equal(res.partial, true);
      assert.deepEqual(res.applied_fields, ['title']);
      assert.equal(res.failed_fields.length, 1);
      assert.equal(res.failed_fields[0].field, 'current_list_price');
      assert.equal(res.failed_fields[0].phase, 'offer');
      assert.equal(res.failed_fields[0].retryable, true);
      assert.ok(res.retry_guidance.some(g => g.field === 'current_list_price' && /429/.test(g.message)));
    } finally {
      globalThis.fetch = origFetch;
    }

    // Read-back mismatch on title returns unpersisted_fields and status 'partial'
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = String(init?.method || 'GET').toUpperCase();
      if (u.includes('/inventory_item/') && method === 'PUT') return new Response(null, { status: 204 });
      if (u.includes('/inventory_item/') && method === 'GET') {
        return new Response(JSON.stringify({
          ...liveInv,
          product: { title: 'Old Title', aspects: { Team: ['Chicago Bears'], Player: ['Mike Singletary'] } }
        }), { status: 200 });
      }
      if (u.includes('/offer?') && method === 'GET') {
        return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    try {
      const res2 = await executePushWrite({
        env: makeEnv(),
        userId: 'usr-1',
        actor: 'test',
        item,
        accessToken: 'ebay-tok-test',
        liveInventory: liveInv,
        liveOffer,
        ebayListingId: '999888777666',
        ebayOfferId: 'off-f12',
        ebayInventorySku: 'SKU-F12',
        selectedFields: ['title', 'aspects'],
        patch: { title: 'New Title', aspects: { Player: ['Mike Singletary'] } },
        forceSkipTokenVerify: true
      });
      assert.equal(res2.status, 'partial');
      assert.deepEqual(res2.applied_fields, ['aspects']);
      assert.ok(res2.unpersisted_fields.some(u => u.field === 'title'));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('F13a-F13b: splits 21-item push_available run (rec_7b31a39b) accurately and blocks bulk push on warnings/pollution', async () => {
    const pushRows = [
      ...Array.from({ length: 12 }, (_, i) => ({
        item_id: `safe-${i}`,
        field_summary: { push_fields: ['description'], classification: { safe_additions: [], placeholder_removals: [], warnings: [] } }
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        item_id: `ph-${i}`,
        field_summary: { push_fields: ['aspects'], classification: { safe_additions: [], placeholder_removals: ['Brand'], warnings: [] } }
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        item_id: `warn-${i}`,
        field_summary: { push_fields: ['aspects'], classification: { safe_additions: [], placeholder_removals: [], warnings: [{ code: 'SEMANTIC_SPORT_POLLUTION' }] } }
      })),
      {
        item_id: 'np-0',
        field_summary: { push_fields: ['condition_description'], classification: { safe_additions: [], placeholder_removals: [], known_non_persistence: [{ field: 'condition_description' }], warnings: [] } }
      }
    ];
    const breakdown = computePushAvailableBreakdown(pushRows);
    assert.equal(breakdown.total, 21);
    assert.equal(breakdown.safe_additions, 12);
    assert.equal(breakdown.placeholder_removals, 5);
    assert.equal(breakdown.warnings, 3);
    assert.equal(breakdown.known_non_persistence_only, 1);
    assert.equal(
      breakdown.primary_buckets.safe_additions +
      breakdown.primary_buckets.placeholder_removals +
      breakdown.primary_buckets.warnings +
      breakdown.primary_buckets.known_non_persistence_only,
      21
    );

    const pollutedItem = {
      id: 'item-f13b',
      user_id: 'usr-1',
      item_name: 'Coldplay Signed CD Insert',
      sport_genre: 'Alternative',
      status: 'Listed',
      ebay_listing_id: '444555666777',
      ebay_offer_id: 'off-f13b',
      ebay_inventory_sku: 'SKU-F13B',
      attributes: JSON.stringify({ ebay_aspects: { Sport: ['NFL'], Team: ['Coldplay'] } })
    };
    const liveInv = {
      sku: 'SKU-F13B',
      condition: 'USED_EXCELLENT',
      product: { title: pollutedItem.item_name, aspects: { Team: ['Coldplay'] } }
    };
    const liveOffer = {
      offerId: 'off-f13b',
      sku: 'SKU-F13B',
      status: 'PUBLISHED',
      pricingSummary: { price: { value: '50.00', currency: 'USD' } },
      listing: { listingId: '444555666777', listingStatus: 'ACTIVE' }
    };
    const preview = await buildPushPreview({
      env: makeEnv(),
      userId: 'usr-1',
      actor: 'jon_ui',
      item: pollutedItem,
      liveInventory: liveInv,
      liveOffer,
      patch: { aspects: { Sport: ['NFL'], Team: ['Coldplay'] } },
      selectedFields: ['aspects']
    });
    const encAccess = await encryptToken('ebay-tok-test', ENC_KEY);
    const encRefresh = await encryptToken('ebay-ref-test', ENC_KEY);
    const db = makeMockDb(pollutedItem, {
      user_id: 'usr-1',
      access_token: encAccess,
      refresh_token: encRefresh,
      access_token_exp: new Date(Date.now() + 3600_000).toISOString(),
      refresh_token_exp: new Date(Date.now() + 86400_000).toISOString(),
      scopes: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.inventory.readonly'
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/inventory_item/')) return new Response(JSON.stringify(liveInv), { status: 200 });
      if (u.includes('/offer?')) return new Response(JSON.stringify({ offers: [liveOffer] }), { status: 200 });
      return new Response('{}', { status: 200 });
    };
    try {
      const req = await makeAuthedRequest('https://techtrekgt.com/outpost/api/ebay/sync-apply', 'POST', {
        item_id: pollutedItem.id,
        direction: 'push',
        bulk: true,
        preview_token: preview.preview_token,
        selected_fields: ['aspects'],
        patch: { aspects: { Sport: ['NFL'], Team: ['Coldplay'] } }
      });
      const res = await syncApplyPost({ request: req, env: makeEnv(db) });
      assert.equal(res.status, 409);
      const data = await res.json();
      assert.equal(data.code, 'BULK_PUSH_BLOCKED_BY_WARNING');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Zero em dashes or en dashes in Tranche 2 test file', () => {
    const content = fs.readFileSync(path.resolve('tests/ai-008-tranche-2-high.test.js'), 'utf8');
    assert.equal(/[\u2013\u2014]/.test(content), false);
  });
});
