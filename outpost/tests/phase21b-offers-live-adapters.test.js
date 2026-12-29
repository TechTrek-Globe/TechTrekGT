import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  onRequestOffersList,
  onRequestOffersSync,
  onRequestOffersPreview,
  onRequestOffersApply
} from '../functions/api/ebay/operations.js';
import {
  isOfferActionsEnabled,
  isOffersLiveGraphqlEnabled,
  isWatcherOfferSendEnabled,
  evaluateOfferCapabilities,
  evaluateOfferAdapterCapabilities,
  fetchNegotiationEligibleItems,
  createOfferPreviewToken,
  logOfferEvent,
  OFFER_ACTIONS_DISABLED_MSG,
  OFFER_WATCHER_UNAVAILABLE_MSG
} from '../functions/utils/offerControl.js';
import {
  OFFER_GRAPHQL_ENDPOINT,
  OFFER_GRAPHQL_SCHEMA_VERIFIED,
  canExecuteOfferGraphql,
  executeOfferGraphqlReadAdapter,
  executeOfferGraphqlWriteAdapter
} from '../functions/utils/offerGraphqlAdapter.js';
import {
  EBAY_SCOPE_SELL_OFFER,
  EBAY_SCOPE_SELL_INVENTORY,
  EBAY_SCOPE_SELL_NEGOTIATION,
  hasSellOfferScope,
  hasSellNegotiationReadScope
} from '../functions/utils/ebayScopes.js';
import { getOperationsSummary } from '../functions/utils/ebayOperations.js';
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
  scopes = `${EBAY_SCOPE_SELL_OFFER} ${EBAY_SCOPE_SELL_INVENTORY}`,
  offers = [],
  items = [],
  actionsEnabled = 'false',
  graphqlEnabled = 'false',
  watcherSendEnabled = 'false',
  kv = createMockKv(),
  jwtSecret = 'test-jwt-secret-phase21b-only-32chars'
} = {}) {
  const audits = [];
  const stateOffers = offers.map(o => ({ ...o }));
  const stateItems = items.map(i => ({ ...i }));
  const offerUpdates = [];
  const itemUpdates = [];

  const execSql = (sql, args) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/FROM users WHERE id = \?/i.test(s)) {
      return { first: { id: userId, email: 'owner@example.com', token_version: 1, role: 'user' }, all: [] };
    }
    if (/SELECT scopes FROM ebay_oauth_tokens WHERE user_id = \?/i.test(s)) {
      return { first: args[0] === userId ? { scopes } : null, all: [] };
    }
    if (/FROM ebay_offers o/i.test(s)) {
      const uid = args[0];
      const rows = stateOffers.filter(o => o.user_id === uid).map(o => {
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
    if (/SELECT status, direction, expires_at FROM ebay_offers WHERE user_id = \?/i.test(s)) {
      const rows = stateOffers.filter(o => o.user_id === args[0]);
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
    if (/UPDATE auction_items/i.test(s)) {
      itemUpdates.push({ sql: s, args });
      return { meta: { changes: 0 } };
    }
    if (/INSERT INTO sync_audit/i.test(s)) {
      audits.push({ sql: s, args });
      return { meta: { changes: 1 } };
    }
    return { first: null, all: [], meta: { changes: 0 } };
  };

  const makeStmt = (sql, args = []) => ({
    sql,
    args,
    bind(...bound) {
      return makeStmt(sql, bound);
    },
    async first() {
      return execSql(sql, args).first ?? null;
    },
    async all() {
      return { results: execSql(sql, args).all ?? [] };
    },
    async run() {
      const res = execSql(sql, args);
      return { ...res, results: res.all ?? [] };
    }
  });

  const env = {
    JWT_SECRET: jwtSecret,
    EBAY_OFFERS_ACTIONS_ENABLED: actionsEnabled,
    EBAY_OFFERS_LIVE_GRAPHQL_ENABLED: graphqlEnabled,
    EBAY_WATCHER_OFFER_SEND_ENABLED: watcherSendEnabled,
    RATE_LIMIT_KV: kv,
    DB: {
      prepare(sql) {
        return makeStmt(sql);
      },
      async batch(stmts) {
        const out = [];
        for (const st of stmts) out.push(await st.run());
        return out;
      }
    }
  };
  return { env, audits, stateOffers, stateItems, offerUpdates, itemUpdates };
}

async function authCookie(env, userId = 'user-1') {
  const token = await createToken({ userId, tv: 1 }, env.JWT_SECRET);
  return `auth_token=${token}`;
}

function makeReq(url, { method = 'GET', cookie = '', body } = {}) {
  const headers = new Headers();
  if (cookie) headers.set('Cookie', cookie);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('Tranche 2.1B: Migration 0034, Negotiation Read Sync & Fail-Closed GraphQL', () => {
  it('1. rebuilds ebay_offers cleanly via Migration 0034 preserving rows, FK cascade, CHECK, and 4 indexes', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      INSERT INTO users (id) VALUES ('u1');
    `);

    const mig0025 = fs.readFileSync(path.join(ROOT, 'migrations/0025_operations_orders_cases_payouts_offers.sql'), 'utf8');
    db.exec(mig0025);

    db.prepare(`
      INSERT INTO ebay_offers (id, user_id, source, external_offer_id, item_id, offer_price, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('ofr-m', 'u1', 'manual_best_offer', 'ext-1', 'itm-1', 42.5, 'open');
    db.prepare(`
      INSERT INTO ebay_offers (id, user_id, source, external_offer_id, item_id, offer_price, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('ofr-n', 'u1', 'negotiation_api', 'ext-2', 'itm-2', 35.0, 'open');

    const beforeCount = db.prepare('SELECT COUNT(*) AS c FROM ebay_offers').get().c;
    assert.equal(beforeCount, 2);

    const mig0034 = fs.readFileSync(path.join(ROOT, 'migrations/0034_ebay_offers_live_adapters.sql'), 'utf8');
    const mig0034NoComments = mig0034.replace(/--.*$/gm, '');
    assert.equal(/\bBEGIN\b|\bCOMMIT\b/i.test(mig0034NoComments), false, 'Migration 0034 must omit explicit BEGIN/COMMIT for D1');
    db.exec(mig0034);

    const afterCount = db.prepare('SELECT COUNT(*) AS c FROM ebay_offers').get().c;
    assert.equal(afterCount, 2);

    const rows = db.prepare('SELECT id, source, direction FROM ebay_offers ORDER BY id').all();
    assert.deepEqual(
      rows.map(r => ({ id: r.id, source: r.source, direction: r.direction })),
      [
        { id: 'ofr-m', source: 'manual_best_offer', direction: 'incoming' },
        { id: 'ofr-n', source: 'negotiation_api', direction: 'outbound' }
      ]
    );

    // Accepts new 'ebay_offer_api' source and new columns
    db.prepare(`
      INSERT INTO ebay_offers (
        id, user_id, source, direction, external_offer_id, thread_id,
        offer_price, counter_price, shipping_est_snapshot, fees_snapshot,
        ad_fee_snapshot, net_proceeds_snapshot, last_synced_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ofr-gql', 'u1', 'ebay_offer_api', 'incoming', 'ext-3', 'thr-1',
      50.0, 58.0, 6.5, 7.2, 1.5, 42.8, '2026-12-29T20:00:00Z', 'countered'
    );

    // Rejects invalid source
    assert.throws(() => {
      db.prepare(`INSERT INTO ebay_offers (id, user_id, source, offer_price) VALUES ('ofr-bad', 'u1', 'bad_source', 10)`).run();
    });

    // Rejects invalid direction
    assert.throws(() => {
      db.prepare(`INSERT INTO ebay_offers (id, user_id, source, direction, offer_price) VALUES ('ofr-baddir', 'u1', 'manual_best_offer', 'sideways', 10)`).run();
    });

    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(fkErrors, []);

    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='ebay_offers' ORDER BY name").all().map(r => r.name);
    assert.ok(indexes.includes('idx_ebay_offers_user_status_exp'));
    assert.ok(indexes.includes('idx_ebay_offers_user_item'));
    assert.ok(indexes.includes('idx_ebay_offers_user_source_ext'));
    assert.ok(indexes.includes('idx_ebay_offers_user_dir_status'));

    // Verify FK cascade works
    db.exec("DELETE FROM users WHERE id = 'u1';");
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ebay_offers').get().c, 0);
  });

  it('2. does not touch Migration 0033 auction_sales columns', () => {
    const mig0034 = fs.readFileSync(path.join(ROOT, 'migrations/0034_ebay_offers_live_adapters.sql'), 'utf8');
    assert.equal(/auction_sales|listing_price_at_sale|sale_price_source/i.test(mig0034), false);
    const schema = fs.readFileSync(path.join(ROOT, 'auction-schema.sql'), 'utf8');
    assert.ok(schema.includes('listing_price_at_sale'));
    assert.ok(schema.includes('sale_price_source'));
    assert.ok(schema.includes("'ebay_offer_api'"));
    assert.ok(schema.includes('idx_ebay_offers_user_dir_status'));
  });

  it('3. syncs /sell/negotiation/v1/find_eligible_items without sell.negotiation, follows same-origin next pagination, and guards cycles', async () => {
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, headers: init?.headers, signal: init?.signal });
      if (url.includes('offset=25')) {
        return new Response(JSON.stringify({
          eligibleItems: [
            { listingId: '222', title: 'Second Item', listingPrice: { value: '45.00' }, discountPercentage: '5' },
            { listingId: '111', title: 'Duplicate Item', listingPrice: { value: '30.00' } }
          ],
          // Loop back to page 1 to verify cycle guard
          next: 'https://api.ebay.com/sell/negotiation/v1/find_eligible_items?limit=25'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        eligibleItems: [
          { listingId: '111', title: 'First Item', listingPrice: { value: '30.00' }, interestedBuyerCount: 4 }
        ],
        next: 'https://api.ebay.com/sell/negotiation/v1/find_eligible_items?limit=25&offset=25'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const res = await fetchNegotiationEligibleItems({
      apiBase: 'https://api.ebay.com',
      accessToken: 'fake-access-token',
      fetchFn,
      limit: 25
    });

    assert.equal(res.ok, true);
    assert.equal(res.pages_fetched, 2);
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].ebay_listing_id, '111');
    assert.equal(res.items[0].interested_count, 4);
    assert.equal(res.items[1].ebay_listing_id, '222');
    assert.equal(res.items[1].min_discount_pct, 5);
    assert.equal(calls[0].headers['X-EBAY-C-MARKETPLACE-ID'], 'EBAY_US');
    assert.ok(calls[0].signal, 'AbortSignal.timeout should be passed');

    // Verify cross-origin next URL is dropped
    const crossOriginCalls = [];
    const crossRes = await fetchNegotiationEligibleItems({
      apiBase: 'https://api.ebay.com',
      accessToken: 'fake-token',
      fetchFn: async (url) => {
        crossOriginCalls.push(url);
        return new Response(JSON.stringify({
          eligibleItems: [{ listingId: '333' }],
          next: 'https://evil.example.com/steal'
        }), { status: 200 });
      }
    });
    assert.equal(crossRes.ok, true);
    assert.equal(crossOriginCalls.length, 1);

    // Verify onRequestOffersSync populates eligible_watcher_items without inflating open_offers
    const { env, stateOffers } = createMockEnv({
      scopes: `${EBAY_SCOPE_SELL_OFFER} ${EBAY_SCOPE_SELL_INVENTORY}`,
      offers: [{ id: 'ofr-1', user_id: 'user-1', source: 'manual_best_offer', direction: 'incoming', status: 'open', offer_price: 20 }]
    });
    const cookie = await authCookie(env);
    const syncRes = await onRequestOffersSync({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/sync', { method: 'POST', cookie, body: {} }),
      env,
      accessToken: 'fake-access-token',
      fetchFn: async () => new Response(JSON.stringify({
        eligibleItems: [{ listingId: '999', title: 'Watch Item', listingPrice: { value: '50.00' }, interestedBuyerCount: 2 }]
      }), { status: 200 })
    });
    const syncJson = await syncRes.json();
    assert.equal(syncRes.status, 200);
    assert.equal(syncJson.negotiation_sync_status, 'ok');
    assert.equal(syncJson.graphql_sync_status, 'gated_pending_schema');
    assert.equal(syncJson.eligible_watcher_items.length, 1);
    assert.equal(syncJson.eligible_watcher_items[0].ebay_listing_id, '999');
    assert.equal(stateOffers.length, 1, 'Must not insert eligible watcher items into ebay_offers');
  });

  it('4. handles Negotiation API 403, 429, and timeout gracefully with zero retries and zero token leakage', async () => {
    for (const status of [403, 429]) {
      let calls = 0;
      const res = await fetchNegotiationEligibleItems({
        apiBase: 'https://api.ebay.com',
        accessToken: 'secret-token-should-not-leak',
        fetchFn: async () => {
          calls++;
          return new Response('upstream error secret-token-should-not-leak', { status });
        }
      });
      assert.equal(res.ok, false);
      assert.equal(calls, 1, `No retries allowed on HTTP ${status}`);
      assert.equal(res.http_status, status);
      assert.equal(String(res.message).includes('secret-token'), false);
    }

    let timeoutCalls = 0;
    const tRes = await fetchNegotiationEligibleItems({
      apiBase: 'https://api.ebay.com',
      accessToken: 'secret-token-should-not-leak',
      fetchFn: async () => {
        timeoutCalls++;
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }
    });
    assert.equal(tRes.ok, false);
    assert.equal(timeoutCalls, 1);
    assert.equal(tRes.outcome, 'timeout');
    assert.equal(tRes.http_status, 504);
  });

  it('5. keeps watcher offer writes blocked when EBAY_WATCHER_OFFER_SEND_ENABLED or master kill switch is false', async () => {
    assert.equal(isWatcherOfferSendEnabled({}), false);
    assert.equal(isWatcherOfferSendEnabled({ EBAY_WATCHER_OFFER_SEND_ENABLED: 'false' }), false);
    assert.equal(isWatcherOfferSendEnabled({ EBAY_WATCHER_OFFER_SEND_ENABLED: 'true' }), true);

    const { env } = createMockEnv({ actionsEnabled: 'true', watcherSendEnabled: 'false' });
    const cookie = await authCookie(env);

    const prevRes = await onRequestOffersPreview({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/preview', {
        method: 'POST',
        cookie,
        body: { action: 'send_watcher_offer', counter_price: 25 }
      }),
      env
    });
    assert.equal(prevRes.status, 400);
    assert.equal((await prevRes.json()).error, OFFER_WATCHER_UNAVAILABLE_MSG);

    const signed = await createOfferPreviewToken(env, {
      userId: 'user-1',
      offerId: 'ofr-1',
      action: 'send_watcher_offer',
      effectivePrice: 25,
      quantity: 1,
      belowFloor: false,
      messageHash: ''
    });
    const applyRes = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: signed.token, confirmed: true, idempotency_key: 'idem-w1' }
      }),
      env
    });
    assert.equal(applyRes.status, 400);
    assert.equal((await applyRes.json()).error, OFFER_WATCHER_UNAVAILABLE_MSG);
  });

  it('6. keeps GraphQL strictly fail-closed with zero outbound calls and zero __schema introspection', async () => {
    assert.equal(OFFER_GRAPHQL_ENDPOINT, 'https://graphqlapi.ebay.com/graphql');
    assert.equal(OFFER_GRAPHQL_SCHEMA_VERIFIED, false);
    assert.equal(isOffersLiveGraphqlEnabled({}), false);
    assert.equal(isOffersLiveGraphqlEnabled({ EBAY_OFFERS_LIVE_GRAPHQL_ENABLED: 'false' }), false);
    assert.equal(canExecuteOfferGraphql({ EBAY_OFFERS_LIVE_GRAPHQL_ENABLED: 'true' }, EBAY_SCOPE_SELL_OFFER), false);

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('GraphQL must not issue outbound fetch while gated');
    };
    try {
      const readRes = await executeOfferGraphqlReadAdapter({
        env: { EBAY_OFFERS_LIVE_GRAPHQL_ENABLED: 'false' },
        scopes: EBAY_SCOPE_SELL_OFFER
      });
      assert.equal(readRes.ok, false);
      assert.equal(readRes.gated, true);
      assert.equal(readRes.graphql_sync_status, 'gated_pending_schema');

      const writeRes = await executeOfferGraphqlWriteAdapter({
        env: { EBAY_OFFERS_LIVE_GRAPHQL_ENABLED: 'true' },
        scopes: EBAY_SCOPE_SELL_OFFER
      });
      assert.equal(writeRes.ok, false);
      assert.equal(writeRes.gated, true);
      assert.equal(writeRes.http_status, 503);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }

    const adapterSrc = fs.readFileSync(path.join(ROOT, 'functions/utils/offerGraphqlAdapter.js'), 'utf8');
    assert.equal(adapterSrc.includes('__schema'), false);
  });

  it('7. keeps sell.offer, sell.inventory, and sell.negotiation strictly isolated', () => {
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_OFFER), true);
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_INVENTORY), false);
    assert.equal(hasSellNegotiationReadScope(EBAY_SCOPE_SELL_OFFER), false);
    assert.equal(hasSellNegotiationReadScope(EBAY_SCOPE_SELL_INVENTORY), false);
    assert.equal(hasSellOfferScope(EBAY_SCOPE_SELL_NEGOTIATION), false);

    const baseCaps = evaluateOfferCapabilities(`${EBAY_SCOPE_SELL_OFFER} ${EBAY_SCOPE_SELL_INVENTORY}`, { EBAY_OFFERS_ACTIONS_ENABLED: 'false' });
    assert.deepEqual(baseCaps, { offers: true, watcher_offers: false, actions_enabled: false });

    const extCaps = evaluateOfferAdapterCapabilities(`${EBAY_SCOPE_SELL_OFFER} ${EBAY_SCOPE_SELL_INVENTORY}`, { EBAY_OFFERS_ACTIONS_ENABLED: 'false' });
    assert.equal(extCaps.offers, true);
    assert.equal(extCaps.watcher_offers_read, true);
    assert.equal(extCaps.watcher_offers, false);
    assert.equal(extCaps.graphql_enabled, false);
    assert.equal(extCaps.actions_enabled, false);
  });

  it('8. preserves kill switch (503), idempotency replay, sync_audit rows, and zero premature Sold writes', async () => {
    assert.equal(isOfferActionsEnabled({ EBAY_OFFERS_ACTIONS_ENABLED: 'false' }), false);

    const { env, audits, itemUpdates, stateOffers } = createMockEnv({
      actionsEnabled: 'false',
      offers: [{ id: 'ofr-1', user_id: 'user-1', item_id: 'itm-1', status: 'open', direction: 'incoming', offer_price: 40 }],
      items: [{ id: 'itm-1', user_id: 'user-1', status: 'Listed', true_total_cost: 5 }]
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
    const prevJson = await prevRes.json();
    assert.equal(prevRes.status, 200);

    const disabledApply = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prevJson.preview_token, confirmed: true, idempotency_key: 'idem-kill' }
      }),
      env
    });
    assert.equal(disabledApply.status, 503);
    assert.equal((await disabledApply.json()).error, OFFER_ACTIONS_DISABLED_MSG);

    // Enable kill switch and verify replay + zero Sold mutation
    env.EBAY_OFFERS_ACTIONS_ENABLED = 'true';
    let adapterCalls = 0;
    const applyAdapter = async () => {
      adapterCalls++;
      return { ok: true, http_status: 200 };
    };
    const ok1 = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prevJson.preview_token, confirmed: true, idempotency_key: 'idem-replay-21b' }
      }),
      env,
      applyAdapter
    });
    const ok2 = await onRequestOffersApply({
      request: makeReq('https://techtrekgt.com/api/ebay/operations/offers/apply', {
        method: 'POST',
        cookie,
        body: { preview_token: prevJson.preview_token, confirmed: true, idempotency_key: 'idem-replay-21b' }
      }),
      env,
      applyAdapter
    });
    assert.equal(ok1.status, 200);
    assert.equal(ok2.status, 200);
    assert.equal((await ok2.json()).idempotent_replay, true);
    assert.equal(adapterCalls, 1);
    assert.equal(stateOffers[0].status, 'accepted');
    assert.equal(itemUpdates.length, 0, 'Accept must never mark auction_items as Sold');
    assert.equal(audits.length, 2, 'Expected intent + outcome sync_audit rows');
  });

  it('9. filters outbound offers out of OFFER_EXPIRING_SOON and open_offers summary counts', async () => {
    const attentionSrc = fs.readFileSync(path.join(ROOT, 'functions/utils/attentionEngine.js'), 'utf8');
    const offerBlock = attentionSrc.slice(
      attentionSrc.indexOf('evaluatedRules.add(ATTENTION_RULES.OFFER_EXPIRING_SOON);'),
      attentionSrc.indexOf('evaluatedRules.add(ATTENTION_RULES.SALE_FEE_DISCREPANCY);')
    );
    assert.ok(offerBlock.includes("direction || 'incoming'") && offerBlock.includes("=== 'outbound'"),
      'OFFER_EXPIRING_SOON must skip outbound offers');

    const soonIso = new Date(Date.now() + 2 * 3600000).toISOString();
    const { env } = createMockEnv({
      offers: [
        { id: 'ofr-in', user_id: 'user-1', status: 'open', direction: 'incoming', expires_at: soonIso },
        { id: 'ofr-out', user_id: 'user-1', status: 'open', direction: 'outbound', expires_at: soonIso }
      ]
    });
    const summary = await getOperationsSummary(env.DB, 'user-1', Date.now(), env);
    assert.equal(summary.counts.open_offers, 1);
    assert.equal(summary.counts.expiring_offers, 1);
    assert.equal(summary.capabilities.negotiation_api, 'read_verified_write_gated');
    assert.equal(summary.capabilities.buyer_best_offers, 'scope_granted_schema_gated');
  });

  it('10. enforces zero Trading XML, zero Marketplace Insights, and zero em dashes across Phase 2.1B files', () => {
    for (const rel of [
      'migrations/0034_ebay_offers_live_adapters.sql',
      'functions/utils/offerControl.js',
      'functions/utils/offerGraphqlAdapter.js',
      'functions/api/ebay/operations.js',
      'functions/utils/ebayOperations.js',
      'src/components/operations/OffersWatchlistTab.jsx'
    ]) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(/GetBestOffers|RespondToBestOffer|api\.ebay\.com\/ws\/api\.dll/i.test(text), false, `Trading XML in ${rel}`);
      assert.equal(/buy\.marketplace\.insights|sell\.marketplace\.insights|ebayInsightsGuard/i.test(text), false, `Insights ref in ${rel}`);
      assert.equal(text.includes('\u2014'), false, `Em dash in ${rel}`);
    }
  });

  it('11. keeps SalesLogView OPS_TABS at 5 and enforces plain-English copy in OffersWatchlistTab.jsx', () => {
    const salesView = fs.readFileSync(path.join(ROOT, 'src/components/SalesLogView.jsx'), 'utf8');
    const opsBlockMatch = salesView.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(opsBlockMatch);
    const tabIds = [...opsBlockMatch[1].matchAll(/id:\s*'([^']+)'/g)].map(m => m[1]);
    assert.equal(tabIds.length, 5);

    const ui = fs.readFileSync(path.join(ROOT, 'src/components/operations/OffersWatchlistTab.jsx'), 'utf8');
    assert.ok(ui.includes('Eligible for watcher offer'));
    assert.ok(ui.includes('Sending offers to watchers is not available yet.'));
    for (const pat of [
      /sell\.offer/i,
      /sell\.negotiation/i,
      /sell\.inventory/i,
      /find_eligible_items/i,
      /__schema/i,
      /REST API/i,
      /GraphQL/i,
      /Trading API/i,
      /Negotiation API/i,
      /Offer API/i,
      /ebay_offer_api/,
      /manual_best_offer/,
      /negotiation_api/,
      /(?<!-)\b(400|401|403|409|502|503|504)\b/
    ]) {
      assert.equal(pat.test(ui), false, `Forbidden term ${pat} found in OffersWatchlistTab.jsx`);
    }
  });

  it('12. redacts sensitive keys from structured JSON logs while keeping approved non-PII keys', () => {
    const logs = [];
    const origLog = console.log;
    console.log = (msg) => logs.push(String(msg));
    try {
      logOfferEvent('info', {
        correlation_id: 'corr-21b',
        action: 'sync',
        outcome: 'ok',
        adapter: 'negotiation_rest',
        eligible_count: 3,
        graphql_gated: true,
        buyer_handle: 'secret-buyer',
        message: 'private buyer note',
        preview_token: 'tok.sig',
        idempotency_key: 'idem-secret',
        access_token: 'oauth-secret',
        authorization: 'Bearer xyz'
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.scope, 'ebay_offers');
    assert.equal(parsed.correlation_id, 'corr-21b');
    assert.equal(parsed.adapter, 'negotiation_rest');
    assert.equal(parsed.eligible_count, 3);
    assert.equal(parsed.graphql_gated, true);
    assert.equal(parsed.buyer_handle, undefined);
    assert.equal(parsed.message, undefined);
    assert.equal(parsed.preview_token, undefined);
    assert.equal(parsed.idempotency_key, undefined);
    assert.equal(parsed.access_token, undefined);
    assert.equal(parsed.authorization, undefined);
  });
});
