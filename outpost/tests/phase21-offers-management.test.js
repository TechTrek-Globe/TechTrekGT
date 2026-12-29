import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  onRequestOffersList,
  onRequestOffersSync,
  onRequestOffersPreview,
  onRequestOffersApply
} from '../functions/api/ebay/operations.js';
import {
  evaluateOfferCapabilities,
  buildOfferPreviewFinancials,
  buildOfferPreviewSummary,
  createOfferPreviewToken,
  verifyOfferPreviewToken,
  sanitizeOfferMessage,
  hashOfferMessage,
  OFFER_PERMISSION_REQUIRED_MSG,
  OFFER_ACTIONS_DISABLED_MSG,
  OFFER_WATCHER_UNAVAILABLE_MSG
} from '../functions/utils/offerControl.js';
import {
  EBAY_SCOPE_SELL_OFFER,
  EBAY_SCOPE_SELL_INVENTORY,
  EBAY_SCOPE_SELL_NEGOTIATION,
  hasSellNegotiationReadScope,
  hasSellOfferScope
} from '../functions/utils/ebayScopes.js';
import { computeFeeBreakdown } from '../src/utils/feeEngine.js';
import { createToken } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function createMockKv() {
  const store = new Map();
  return {
    store,
    async get(key, opts) {
      const val = store.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, String(val));
    }
  };
}

function createMockEnv({
  userId = 'user-1',
  scopes = '',
  offers = [],
  items = [],
  actionsEnabled = 'false',
  kv = createMockKv(),
  jwtSecret = 'test-jwt-secret-phase21a-only-32chars'
} = {}) {
  const audits = [];
  const itemUpdates = [];
  const offerUpdates = [];
  const stateOffers = offers.map(o => ({ ...o }));
  const stateItems = items.map(i => ({ ...i }));

  const execSql = (sql, args) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/FROM users WHERE id = \?/i.test(s)) {
      return { first: { id: userId, email: 'owner@example.com', token_version: 1, role: 'user' }, all: [] };
    }
    if (/SELECT scopes FROM ebay_oauth_tokens WHERE user_id = \?/i.test(s)) {
      const uid = args[0];
      return { first: uid === userId ? { scopes } : null, all: [] };
    }
    if (/FROM ebay_offers o/i.test(s)) {
      const uid = args[0];
      const rows = stateOffers
        .filter(o => o.user_id === uid)
        .map(o => {
          const it = stateItems.find(i => i.id === o.item_id && i.user_id === uid) || null;
          return {
            ...o,
            item_name: it?.item_name || o.title_snapshot || null,
            item_sku: it?.sku || o.sku || null,
            current_list_price: it?.current_list_price ?? o.list_price_snapshot ?? null,
            floor_price: it?.floor_price ?? null,
            min_sell_price: it?.min_sell_price ?? null,
            true_total_cost: it?.true_total_cost ?? null,
            unit_price: it?.unit_price ?? null,
            platform_fee_pct: it?.platform_fee_pct ?? null,
            platform_flat_fee: it?.platform_flat_fee ?? null,
            ebay_promoted_rate: it?.ebay_promoted_rate ?? null,
            boost_pct: it?.boost_pct ?? null,
            buyer_shipping_cost: it?.buyer_shipping_cost ?? null,
            est_shipping_cost: it?.est_shipping_cost ?? null,
            item_listing_id: it?.ebay_listing_id ?? o.ebay_listing_id ?? null
          };
        });
      return { first: rows[0] || null, all: rows };
    }
    if (/SELECT \* FROM ebay_offers WHERE id = \? AND user_id = \?/i.test(s)) {
      const row = stateOffers.find(o => o.id === args[0] && o.user_id === args[1]) || null;
      return { first: row, all: row ? [row] : [] };
    }
    if (/SELECT \* FROM auction_items WHERE id = \? AND user_id = \?/i.test(s)) {
      const row = stateItems.find(i => i.id === args[0] && i.user_id === args[1]) || null;
      return { first: row, all: row ? [row] : [] };
    }
    if (/UPDATE ebay_offers SET status = \?/i.test(s)) {
      const [status, id, uid] = args;
      const row = stateOffers.find(o => o.id === id && o.user_id === uid);
      if (row) {
        row.status = status;
        offerUpdates.push({ id, status });
      }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (/UPDATE auction_items SET/i.test(s)) {
      itemUpdates.push({ sql: s, args });
      return { meta: { changes: 0 } };
    }
    if (/INSERT INTO sync_audit/i.test(s)) {
      audits.push({ sql: s, args });
      return { meta: { changes: 1 } };
    }
    return { first: null, all: [], meta: { changes: 0 } };
  };

  const makeStmt = (sql, boundArgs = []) => ({
    sql,
    boundArgs,
    bind(...args) {
      return makeStmt(sql, args);
    },
    async first() {
      return execSql(sql, boundArgs).first ?? null;
    },
    async all() {
      return { results: execSql(sql, boundArgs).all || [] };
    },
    async run() {
      const res = execSql(sql, boundArgs);
      return { success: true, meta: res.meta || { changes: 1 } };
    }
  });

  const env = {
    JWT_SECRET: jwtSecret,
    EBAY_OFFERS_ACTIONS_ENABLED: actionsEnabled,
    RATE_LIMIT_KV: kv,
    DB: {
      prepare(sql) {
        return makeStmt(sql);
      },
      async batch(stmts) {
        const out = [];
        for (const st of stmts) {
          out.push(await st.run());
        }
        return out;
      }
    }
  };

  return { env, audits, itemUpdates, offerUpdates, stateOffers, stateItems, kv };
}

async function authCookie(env, userId = 'user-1') {
  const token = await createToken({ userId, tv: 1, exp: Math.floor(Date.now() / 1000) + 3600 }, env.JWT_SECRET);
  return `auth_token=${token}`;
}

function makeReq(url, { method = 'GET', cookie = '', body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

describe('Phase 2.1A: Offers Management Guardrails & Plain-English UI', () => {
  it('1. gates ungranted scope (sell.inventory without sell.offer) with 0 outbound fetch calls while serving local D1 rows', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('Unexpected outbound fetch call');
    };
    try {
      const { env } = createMockEnv({
        scopes: EBAY_SCOPE_SELL_INVENTORY,
        offers: [{ id: 'ofr-local', user_id: 'user-1', status: 'open', offer_price: 40, item_id: null, buyer_handle: 'secret_buyer' }]
      });
      const cookie = await authCookie(env);

      const listRes = await onRequestOffersList({ request: makeReq('https://techtrekgt.com/api/ebay/operations/offers', { cookie }), env });
      const listJson = await listRes.json();
      assert.equal(listRes.status, 200);
      assert.equal(listJson.offers.length, 1);
      assert.equal(listJson.capabilities.offers, false);
      assert.equal(listJson.capabilities.watcher_offers, false);
      assert.equal(listJson.degraded, true);
      assert.equal(listJson.degraded_message, OFFER_PERMISSION_REQUIRED_MSG);

      const syncRes = await onRequestOffersSync({ request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/sync', { method: 'POST', cookie, body: {} }), env });
      const syncJson = await syncRes.json();
      assert.equal(syncRes.status, 200);
      assert.equal(syncJson.synced, false);
      assert.equal(syncJson.available, false);
      assert.equal(syncJson.message, OFFER_PERMISSION_REQUIRED_MSG);
      assert.equal(syncJson.offers.length, 1);

      const prevRes = await onRequestOffersPreview({ request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', { method: 'POST', cookie, body: { offer_id: 'ofr-local', action: 'accept' } }), env });
      const prevJson = await prevRes.json();
      assert.equal(prevRes.status, 403);
      assert.equal(prevJson.error, OFFER_PERMISSION_REQUIRED_MSG);

      const applyEnv = { ...env, EBAY_OFFERS_ACTIONS_ENABLED: 'true' };
      const applyRes = await onRequestOffersApply({ request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', { method: 'POST', cookie, body: { confirmed: true, idempotency_key: 'k1', preview_token: 'x.y' } }), env: applyEnv });
      const applyJson = await applyRes.json();
      assert.equal(applyRes.status, 403);
      assert.equal(applyJson.error, OFFER_PERMISSION_REQUIRED_MSG);

      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('2. isolates sell.offer from sell.negotiation and keeps watcher_offers false', async () => {
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_OFFER), true);
    assert.equal(hasSellNegotiationReadScope(EBAY_SCOPE_SELL_OFFER), false);
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_NEGOTIATION), false);
    assert.equal(hasSellOfferScope('https://api.ebay.com/oauth/api_scope/sell.offer.readonly'), false);

    const caps = evaluateOfferCapabilities(`${EBAY_SCOPE_SELL_OFFER} ${EBAY_SCOPE_SELL_INVENTORY}`, { EBAY_OFFERS_ACTIONS_ENABLED: 'true' });
    assert.deepEqual(caps, { offers: true, watcher_offers: false, actions_enabled: true });

    const { env } = createMockEnv({ scopes: EBAY_SCOPE_SELL_OFFER });
    const cookie = await authCookie(env);
    const res = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', {
        method: 'POST',
        cookie,
        body: { action: 'send_watcher_offer', counter_price: 25 }
      }),
      env
    });
    const json = await res.json();
    assert.equal(res.status, 400);
    assert.equal(json.error, OFFER_WATCHER_UNAVAILABLE_MSG);
  });

  it('3. computes preview financials matching computeFeeBreakdown to $0.01 including buyer shipping and $0 COGS Vine', () => {
    const paidItem = {
      true_total_cost: 12.5,
      platform_fee_pct: 0.1325,
      platform_flat_fee: 0.4,
      ebay_promoted_rate: 0.03,
      buyer_shipping_cost: 6.95,
      est_shipping_cost: 6.5,
      floor_price: 0,
      min_sell_price: 0
    };
    const expected = computeFeeBreakdown({
      sellPrice: 42,
      cogs: 12.5,
      platform_fee_pct: 0.1325,
      platform_flat_fee: 0.4,
      ebay_promoted_rate: 0.03,
      buyer_shipping_cost: 6.95,
      est_shipping_cost: 6.5
    });
    const fin = buildOfferPreviewFinancials({ effectivePrice: 42, item: paidItem });
    assert.equal(fin.gross_item_price, 42);
    assert.equal(fin.buyer_shipping_paid, 6.95);
    assert.equal(fin.gross_sale_total, expected.grossRevenue);
    assert.equal(fin.ebay_selling_fee, expected.finalValueFee);
    assert.equal(fin.platform_flat_fee, expected.platformFlatFee);
    assert.equal(fin.promoted_ad_fee, expected.promotedFee);
    assert.equal(fin.shipping_label_estimate, expected.shippingCost);
    assert.equal(fin.total_fees, expected.totalFees);
    assert.equal(fin.net_proceeds, expected.netProceeds);
    assert.equal(fin.net_profit, expected.netProfit);
    assert.equal(fin.below_floor, false);

    // $0 COGS Vine item priced below manual floor override triggers below_floor warning
    const vineItem = {
      true_total_cost: 0,
      unit_price: 0,
      platform_fee_pct: 0.1325,
      platform_flat_fee: 0.4,
      ebay_promoted_rate: 0,
      buyer_shipping_cost: 0,
      est_shipping_cost: 5,
      floor_price: 15
    };
    const vineFin = buildOfferPreviewFinancials({ effectivePrice: 10, item: vineItem });
    assert.equal(vineFin.cogs_landed_cost, 0);
    assert.equal(vineFin.break_even_floor, 15);
    assert.equal(vineFin.below_floor, true);
    assert.equal(vineFin.floor_delta, -5);
    const summary = buildOfferPreviewSummary({ action: 'accept', effectivePrice: 10, financials: vineFin });
    assert.equal(summary.warning_badge, 'Below your break-even floor');
    assert.equal(summary.requires_confirmation, true);
    assert.equal(summary.action_fee_usd, 0);
  });

  it('4. rejects missing, tampered, cross-user, and expired preview_token values', async () => {
    const env = { JWT_SECRET: 'test-jwt-secret-phase21a-only-32chars' };
    const missing = await verifyOfferPreviewToken(env, '', { userId: 'user-1' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'PREVIEW_TOKEN_MISSING');

    const { token } = await createOfferPreviewToken(env, {
      userId: 'user-1',
      offerId: 'ofr-1',
      action: 'accept',
      effectivePrice: 40,
      quantity: 1,
      belowFloor: false,
      messageHash: await hashOfferMessage('')
    });

    const tampered = `${token.slice(0, -2)}AA`;
    const tamperedRes = await verifyOfferPreviewToken(env, tampered, { userId: 'user-1' });
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.code, 'PREVIEW_TOKEN_INVALID');

    const crossUser = await verifyOfferPreviewToken(env, token, { userId: 'user-2' });
    assert.equal(crossUser.ok, false);
    assert.equal(crossUser.code, 'PREVIEW_TOKEN_MISMATCH');

    const { token: expiredToken } = await createOfferPreviewToken(env, {
      userId: 'user-1',
      offerId: 'ofr-1',
      action: 'accept',
      effectivePrice: 40,
      quantity: 1,
      belowFloor: false,
      messageHash: await hashOfferMessage('')
    }, -1000);
    const expiredRes = await verifyOfferPreviewToken(env, expiredToken, { userId: 'user-1' });
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.code, 'PREVIEW_TOKEN_EXPIRED');
  });

  it('5. enforces confirmed:true, KV idempotency replay (adapter called once), and message tampering guard', async () => {
    const { env, audits, itemUpdates } = createMockEnv({
      scopes: EBAY_SCOPE_SELL_OFFER,
      actionsEnabled: 'true',
      offers: [{ id: 'ofr-1', user_id: 'user-1', status: 'open', offer_price: 50, item_id: 'itm-1', external_offer_id: 'ext-1', buyer_handle: 'hidden_buyer' }],
      items: [{ id: 'itm-1', user_id: 'user-1', status: 'Listed', true_total_cost: 10, current_list_price: 60, platform_fee_pct: 0.1325, platform_flat_fee: 0.4, est_shipping_cost: 5 }]
    });
    const cookie = await authCookie(env);

    const prevRes = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', {
        method: 'POST',
        cookie,
        body: { offer_id: 'ofr-1', action: 'accept' }
      }),
      env
    });
    const prev = await prevRes.json();
    assert.equal(prevRes.status, 200);
    assert.equal(prev.requires_confirmation, true);

    const noConfirm = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prev.preview_token, confirmed: false, idempotency_key: 'idem-1' }
      }),
      env
    });
    assert.equal(noConfirm.status, 400);

    let adapterCalls = 0;
    const applyAdapter = async () => {
      adapterCalls++;
      return { ok: true, http_status: 200 };
    };

    const first = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prev.preview_token, confirmed: true, idempotency_key: 'idem-1' }
      }),
      env,
      applyAdapter
    });
    const firstJson = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstJson.applied, true);
    assert.equal(firstJson.status, 'accepted');
    assert.equal(adapterCalls, 1);
    assert.equal(itemUpdates.length, 0, 'Accept must never mark auction_items as Sold');
    assert.ok(audits.length >= 2, 'Expected intent and outcome sync_audit writes');

    const second = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prev.preview_token, confirmed: true, idempotency_key: 'idem-1' }
      }),
      env,
      applyAdapter
    });
    const secondJson = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondJson.idempotent_replay, true);
    assert.equal(adapterCalls, 1, 'Idempotent replay must not call adapter twice');
  });

  it('6. enforces EBAY_OFFERS_ACTIONS_ENABLED kill switch (503) while keeping GET and preview working', async () => {
    const { env } = createMockEnv({
      scopes: EBAY_SCOPE_SELL_OFFER,
      actionsEnabled: 'false',
      offers: [{ id: 'ofr-1', user_id: 'user-1', status: 'open', offer_price: 50, item_id: 'itm-1' }],
      items: [{ id: 'itm-1', user_id: 'user-1', status: 'Listed', true_total_cost: 10, current_list_price: 60 }]
    });
    const cookie = await authCookie(env);

    const listRes = await onRequestOffersList({ request: makeReq('https://techtrekgt.com/api/ebay/operations/offers', { cookie }), env });
    assert.equal(listRes.status, 200);

    const prevRes = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', {
        method: 'POST',
        cookie,
        body: { offer_id: 'ofr-1', action: 'decline' }
      }),
      env
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();

    const applyRes = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prev.preview_token, confirmed: true, idempotency_key: 'idem-kill' }
      }),
      env
    });
    const applyJson = await applyRes.json();
    assert.equal(applyRes.status, 503);
    assert.equal(applyJson.error, OFFER_ACTIONS_DISABLED_MSG);
  });

  it('7. rejects closed offers and Sold items with 409 and fails closed when adapter is absent', async () => {
    const { env } = createMockEnv({
      scopes: EBAY_SCOPE_SELL_OFFER,
      actionsEnabled: 'true',
      offers: [
        { id: 'ofr-closed', user_id: 'user-1', status: 'declined', offer_price: 20, item_id: null },
        { id: 'ofr-sold', user_id: 'user-1', status: 'open', offer_price: 20, item_id: 'itm-sold' },
        { id: 'ofr-open', user_id: 'user-1', status: 'open', offer_price: 30, item_id: 'itm-live' }
      ],
      items: [
        { id: 'itm-sold', user_id: 'user-1', status: 'Sold', true_total_cost: 5 },
        { id: 'itm-live', user_id: 'user-1', status: 'Listed', true_total_cost: 5 }
      ]
    });
    const cookie = await authCookie(env);

    const closedPrev = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', { method: 'POST', cookie, body: { offer_id: 'ofr-closed', action: 'accept' } }),
      env
    });
    assert.equal(closedPrev.status, 409);

    const soldPrev = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', { method: 'POST', cookie, body: { offer_id: 'ofr-sold', action: 'accept' } }),
      env
    });
    assert.equal(soldPrev.status, 409);

    const openPrev = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', { method: 'POST', cookie, body: { offer_id: 'ofr-open', action: 'accept' } }),
      env
    });
    const prevJson = await openPrev.json();
    const failClosed = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prevJson.preview_token, confirmed: true, idempotency_key: 'idem-no-adapter' }
      }),
      env
    });
    assert.equal(failClosed.status, 503);
  });

  it('8. enforces zero Trading XML and zero Marketplace Insights references in new Phase 2.1A code', () => {
    for (const rel of [
      'functions/utils/offerControl.js',
      'functions/api/ebay/operations.js',
      'src/components/operations/OffersWatchlistTab.jsx'
    ]) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(/GetBestOffers|RespondToBestOffer|api\.ebay\.com\/ws\/api\.dll/i.test(text), false, `Trading XML found in ${rel}`);
      assert.equal(/buy\.marketplace\.insights|sell\.marketplace\.insights|ebayInsightsGuard/i.test(text), false, `Insights ref found in ${rel}`);
      assert.equal(text.includes('\u2014'), false, `Em dash found in ${rel}`);
    }
  });

  it('9. keeps SalesLogView OPS_TABS at 5 and enforces plain-English OffersWatchlistTab copy', () => {
    const salesView = fs.readFileSync(path.join(ROOT, 'src/components/SalesLogView.jsx'), 'utf8');
    const opsBlockMatch = salesView.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(opsBlockMatch, 'OPS_TABS declaration must exist');
    const tabIds = [...opsBlockMatch[1].matchAll(/id:\s*'([^']+)'/g)].map(m => m[1]);
    assert.equal(tabIds.length, 5, `Expected 5 OPS_TABS, got ${tabIds.length}`);

    const ui = fs.readFileSync(path.join(ROOT, 'src/components/operations/OffersWatchlistTab.jsx'), 'utf8');
    const bannedPatterns = [
      /sell\.offer/i,
      /sell\.negotiation/i,
      /sell\.inventory/i,
      /REST API/i,
      /GraphQL/i,
      /Trading API/i,
      /Negotiation API/i,
      /Offer API/i,
      /Best Offer API/i,
      /Phase 2\.1/i,
      /Phase 3B/i,
      /buyer_user/,
      /manual_best_offer/,
      /negotiation_api/,
      /ebay_offers/,
      /OFFERS_SCOPE_REQUIRED/,
      /PREVIEW_TOKEN_/,
      /(?<!-)\b(400|401|403|409|502|503|504)\b/
    ];
    for (const pat of bannedPatterns) {
      assert.equal(pat.test(ui), false, `Banned term ${pat} found in OffersWatchlistTab.jsx`);
    }
    assert.ok(ui.includes('Review offers from buyers, check your profit before responding, and send your reply to eBay.'));
    assert.ok(ui.includes('$0.00'));
    assert.ok(ui.includes('Available after updating eBay permissions.'));
    assert.ok(ui.includes('Incoming buyer offers'));
    assert.ok(ui.includes('Pending counters'));
    assert.ok(ui.includes('Watch &amp; history'));
    assert.ok(ui.includes('aria-modal="true"'));
  });

  it('10. emits structured JSON logs with correlation_id and outcome and redacts buyer_handle, message, and preview_token', async () => {
    const logs = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (msg) => logs.push(String(msg));
    console.warn = (msg) => logs.push(String(msg));
    try {
      const { env } = createMockEnv({
        scopes: EBAY_SCOPE_SELL_OFFER,
        offers: [{ id: 'ofr-log', user_id: 'user-1', status: 'open', offer_price: 45, item_id: 'itm-1', buyer_handle: 'super_secret_buyer_handle' }],
        items: [{ id: 'itm-1', user_id: 'user-1', status: 'Listed', true_total_cost: 10, current_list_price: 60 }]
      });
      const cookie = await authCookie(env);
      const msgText = sanitizeOfferMessage('PRIVATE_NOTE_DO_NOT_LOG');
      const res = await onRequestOffersPreview({
        request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', {
          method: 'POST',
          cookie,
          body: { offer_id: 'ofr-log', action: 'counter', counter_price: 52, message: msgText }
        }),
        env
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.ok(logs.length >= 1);
      const joined = logs.join('\n');
      assert.equal(joined.includes('super_secret_buyer_handle'), false);
      assert.equal(joined.includes('PRIVATE_NOTE_DO_NOT_LOG'), false);
      assert.equal(joined.includes(json.preview_token), false);
      const parsed = JSON.parse(logs[logs.length - 1]);
      assert.equal(parsed.scope, 'ebay_offers');
      assert.equal(parsed.outcome, 'previewed');
      assert.ok(parsed.correlation_id);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
  });
});
