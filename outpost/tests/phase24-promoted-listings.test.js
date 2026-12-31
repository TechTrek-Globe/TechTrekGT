import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  PROMOTIONS_PERMISSION_REQUIRED_MSG,
  PROMOTIONS_PREVIEW_TOKEN_TTL_MS,
  MAX_PROMOTIONS_BATCH_ITEMS,
  evaluatePromotionCapabilities,
  isPromotionsLiveAdapterReady,
  formatEbayBidPercentage,
  parseEbayBidPercentage,
  normalizeMarketingAd,
  fetchAllCampaignAds,
  executeEbayPromotionWriteAdapter,
  validatePromotionActionAndRate,
  buildPromotionItemPreview,
  createPromotionPreviewToken,
  verifyPromotionPreviewToken,
  hashPromotionItemIds,
  hashPromotionItemsState,
  logPromotionEvent
} from '../functions/utils/promotionControl.js';
import {
  EBAY_SCOPE_SELL_MARKETING,
  EBAY_SCOPE_SELL_MARKETING_READONLY
} from '../functions/utils/ebayScopes.js';
import { computeFeeBreakdown } from '../src/utils/feeEngine.js';
import {
  onRequestSummary,
  onRequestPayouts,
  onRequestPromotionsSync,
  onRequestPromotionsPreview,
  onRequestPromotionsApply
} from '../functions/api/ebay/operations.js';
import { discoverPromotedRateViaMarketing } from '../functions/api/ebay/tokenHelper.js';
import { onRequestPost as createListingPost } from '../functions/api/ebay/create-listing.js';
import { ITEM_MODAL_TABS } from '../src/utils/itemModalTabs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = fs.realpathSync.native(path.resolve(__dirname, '..'));

async function createSignedAuthCookie(userId = 'user-1', secret = 'test-secret-phase24') {
  const enc = new TextEncoder();
  const b64url = (u8) => Buffer.from(u8).toString('base64url');
  const headerB64 = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadB64 = b64url(enc.encode(JSON.stringify({
    userId,
    tv: 1,
    exp: Math.floor(Date.now() / 1000) + 3600
  })));
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${headerB64}.${payloadB64}`));
  return `auth_token=${headerB64}.${payloadB64}.${b64url(new Uint8Array(sig))}`;
}

function createMockKv() {
  const store = new Map();
  return {
    store,
    async get(key, opts) {
      const val = store.get(key);
      if (val == null) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, String(val));
    }
  };
}

function createMockDb({ items = [], scopes = '', sales = [] } = {}) {
  const auditRows = [];
  const itemMap = new Map(items.map(it => [it.id, { ...it }]));
  const salesMap = new Map(sales.map(s => [s.id, { ...s }]));

  const makeStmt = (sql, binds = []) => ({
    sql,
    binds,
    bind(...args) {
      return makeStmt(sql, args);
    },
    async first() {
      if (sql.includes('FROM users')) {
        return { id: binds[0] || 'user-1', email: 'owner@test.local', token_version: 1, is_admin: 0 };
      }
      if (sql.includes('SELECT scopes FROM ebay_oauth_tokens')) {
        return { scopes };
      }
      if (sql.includes('FROM ebay_oauth_tokens')) {
        return null;
      }
      if (sql.includes('COUNT(*)')) return { cnt: 0, total: 0, c: 0 };
      return null;
    },
    async all() {
      if (sql.includes('FROM auction_items') && sql.includes('WHERE user_id = ?')) {
        const uid = binds[0];
        if (sql.includes("status NOT IN ('Sold'")) {
          return {
            results: Array.from(itemMap.values()).filter(
              it => it.user_id === uid && it.ebay_listing_id && !['Sold', 'Returned', 'Returned / Refunded'].includes(it.status)
            )
          };
        }
        return {
          results: Array.from(itemMap.values()).filter(it => it.user_id === uid)
        };
      }
      return { results: [] };
    },
    async run() {
      if (sql.includes('INSERT INTO sync_audit')) {
        auditRows.push({ sql, binds });
      }
      if (sql.includes('UPDATE auction_items SET ebay_promoted_rate = ?')) {
        const [rate, boost, id] = binds;
        const row = itemMap.get(id);
        if (row) {
          row.ebay_promoted_rate = rate;
          row.boost_pct = boost;
        }
      }
      return { success: true, meta: { changes: 1 } };
    }
  });

  return {
    auditRows,
    itemMap,
    salesMap,
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

function makeEnv({ db, kv, enabled = 'false' }) {
  return {
    DB: db,
    RATE_LIMIT_KV: kv || createMockKv(),
    JWT_SECRET: 'test-secret-phase24',
    EBAY_PROMOTIONS_ACTIONS_ENABLED: enabled
  };
}

describe('Phase 2.4 Tranche 2.4A: Promoted Listings Guardrails & Plain-English UX', () => {
  it('1. gates capabilities strictly on token-exact sell.marketing (rejects sell.marketing.readonly)', () => {
    const withWrite = evaluatePromotionCapabilities(EBAY_SCOPE_SELL_MARKETING, { EBAY_PROMOTIONS_ACTIONS_ENABLED: 'false' });
    assert.equal(withWrite.promotions_read, true);
    assert.equal(withWrite.promotions_write, true);
    assert.equal(withWrite.actions_enabled, false);
    assert.equal(withWrite.live_adapter_ready, true);

    const adapterOff = evaluatePromotionCapabilities(EBAY_SCOPE_SELL_MARKETING, {
      EBAY_PROMOTIONS_ACTIONS_ENABLED: 'false',
      EBAY_PROMOTIONS_LIVE_ADAPTER_READY: 'false'
    });
    assert.equal(adapterOff.live_adapter_ready, false);
    assert.equal(isPromotionsLiveAdapterReady({ EBAY_PROMOTIONS_LIVE_ADAPTER_READY: 'false' }), false);

    const withReadonly = evaluatePromotionCapabilities(EBAY_SCOPE_SELL_MARKETING_READONLY, { EBAY_PROMOTIONS_ACTIONS_ENABLED: 'true' });
    assert.equal(withReadonly.promotions_read, false);
    assert.equal(withReadonly.promotions_write, false);

    const withEmpty = evaluatePromotionCapabilities('', {});
    assert.equal(withEmpty.promotions_read, false);
    assert.equal(withEmpty.promotions_write, false);
  });

  it('2. returns plain degraded message with 0 outbound calls on sync when ungranted', async () => {
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_MARKETING_READONLY,
      items: [{ id: 'it-1', user_id: 'user-1', status: 'Listed', ebay_listing_id: '123456789012', current_list_price: 50, ebay_promoted_rate: 4 }]
    });
    const env = makeEnv({ db, enabled: 'true' });
    const cookie = await createSignedAuthCookie('user-1');

    let outboundCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { outboundCalls += 1; throw new Error('unexpected fetch'); };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_ids: ['it-1'] })
      });
      const res = await onRequestPromotionsSync({ request: req, env });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.degraded, true);
      assert.equal(data.message, PROMOTIONS_PERMISSION_REQUIRED_MSG);
      assert.equal(outboundCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('3. enforces rate validation (0 for remove, 15% soft warn, 20% hard cap) and preview floor math parity', () => {
    assert.equal(validatePromotionActionAndRate('remove', 0).ok, true);
    assert.equal(validatePromotionActionAndRate('remove', 5).ok, false);
    assert.equal(validatePromotionActionAndRate('set_rate', 20.1).ok, false);
    assert.equal(validatePromotionActionAndRate('set_rate', 20.1).code, 'RATE_ABOVE_HARD_CAP');
    assert.equal(validatePromotionActionAndRate('set_rate', -1).ok, false);
    const soft = validatePromotionActionAndRate('set_rate', 16);
    assert.equal(soft.ok, true);
    assert.ok(soft.soft_warning);

    const item = {
      id: 'it-math',
      current_list_price: 35,
      true_total_cost: 20,
      est_shipping_cost: 7,
      buyer_shipping_cost: 0,
      platform_fee_pct: 0.1325,
      platform_flat_fee: 0.4,
      ebay_promoted_rate: 2,
      min_sell_price: 38
    };
    const preview = buildPromotionItemPreview(item, 12);
    const expected = computeFeeBreakdown({
      sellPrice: 35,
      cogs: 20,
      platform_fee_pct: 0.1325,
      platform_flat_fee: 0.4,
      buyer_shipping_cost: 0,
      est_shipping_cost: 7,
      ebay_promoted_rate: 12
    });
    assert.equal(preview.projected_ad_spend_usd, expected.promotedFee);
    assert.equal(preview.projected_net_profit_usd, expected.netProfit);
    assert.equal(preview.below_floor, true);
    assert.ok(preview.below_floor_warning);
  });

  it('4. enforces 5-min user-bound HMAC preview tokens (expiry, user mismatch, tamper, no secrets)', async () => {
    const env = { JWT_SECRET: 'test-secret-phase24' };
    const itemIdsHash = await hashPromotionItemIds(['it-1']);
    const stateHash = await hashPromotionItemsState([{ id: 'it-1', status: 'Listed', ebay_listing_id: '123', current_list_price: 50, ebay_promoted_rate: 2 }]);
    const { token } = await createPromotionPreviewToken(env, {
      userId: 'user-1',
      action: 'set_rate',
      campaignId: null,
      proposedRatePct: 5,
      itemIdsHash,
      projectedAdSpendUsd: 2.5,
      belowFloor: false,
      stateHash
    });

    const payloadJson = Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
    assert.equal(payloadJson.includes('test-secret'), false);

    const okRes = await verifyPromotionPreviewToken(env, token, { userId: 'user-1' });
    assert.equal(okRes.ok, true);

    const wrongUser = await verifyPromotionPreviewToken(env, token, { userId: 'user-2' });
    assert.equal(wrongUser.ok, false);
    assert.equal(wrongUser.code, 'PREVIEW_TOKEN_MISMATCH');

    const tampered = await verifyPromotionPreviewToken(env, `${token}x`, { userId: 'user-1' });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, 'PREVIEW_TOKEN_INVALID');

    const expired = await createPromotionPreviewToken(env, {
      userId: 'user-1',
      action: 'set_rate',
      proposedRatePct: 5,
      itemIdsHash,
      projectedAdSpendUsd: 2.5,
      belowFloor: false,
      stateHash
    }, -1000);
    const expCheck = await verifyPromotionPreviewToken(env, expired.token, { userId: 'user-1' });
    assert.equal(expCheck.ok, false);
    assert.equal(expCheck.code, 'PREVIEW_TOKEN_EXPIRED');
    assert.equal(PROMOTIONS_PREVIEW_TOKEN_TTL_MS, 5 * 60 * 1000);
  });

  it('5. preview enforces max 25 items and returns requires_confirmation: true with 0 outbound calls', async () => {
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_MARKETING,
      items: [{ id: 'it-1', user_id: 'user-1', status: 'Listed', ebay_listing_id: '123456789012', current_list_price: 50, true_total_cost: 10, est_shipping_cost: 7, ebay_promoted_rate: 2 }]
    });
    const env = makeEnv({ db, enabled: 'false' });
    const cookie = await createSignedAuthCookie('user-1');

    const tooManyIds = Array.from({ length: MAX_PROMOTIONS_BATCH_ITEMS + 1 }, (_, i) => `it-${i}`);
    const badReq = new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ item_ids: tooManyIds, action: 'set_rate', proposed_rate_pct: 5 })
    });
    const badRes = await onRequestPromotionsPreview({ request: badReq, env });
    assert.equal(badRes.status, 400);

    let outboundCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { outboundCalls += 1; throw new Error('unexpected fetch'); };
    try {
      const req = new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_ids: ['it-1'], action: 'set_rate', proposed_rate_pct: 6 })
      });
      const res = await onRequestPromotionsPreview({ request: req, env });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.requires_confirmation, true);
      assert.ok(data.preview_token);
      assert.equal(data.summary.total_projected_ad_spend_usd, 3);
      assert.equal(data.summary.total_ad_spend_delta_usd, 2);
      assert.equal(outboundCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('6. apply enforces kill switch (503), scope (403), confirmed (400), idempotency_key (400), fail-closed (503), KV replay, Sold lock (409), and zero sales mutation', async () => {
    const baseItem = {
      id: 'it-1', user_id: 'user-1', status: 'Listed', ebay_listing_id: '123456789012',
      current_list_price: 50, true_total_cost: 10, est_shipping_cost: 7, ebay_promoted_rate: 2
    };
    const kv = createMockKv();
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_MARKETING,
      items: [baseItem],
      sales: [{ id: 'sale-1', promoted_listing_fee: 1.25 }]
    });
    const cookie = await createSignedAuthCookie('user-1');

    // Kill switch off -> 503
    const disabledRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({})
      }),
      env: makeEnv({ db, kv, enabled: 'false' })
    });
    assert.equal(disabledRes.status, 503);

    // Ungranted scope -> 403
    const noScopeDb = createMockDb({ scopes: EBAY_SCOPE_SELL_MARKETING_READONLY, items: [baseItem] });
    const noScopeRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({})
      }),
      env: makeEnv({ db: noScopeDb, kv, enabled: 'true' })
    });
    assert.equal(noScopeRes.status, 403);

    const env = makeEnv({ db, kv, enabled: 'true' });
    const previewRes = await onRequestPromotionsPreview({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_ids: ['it-1'], action: 'set_rate', proposed_rate_pct: 5 })
      }),
      env
    });
    const previewData = await previewRes.json();

    // Missing confirmed -> 400
    const noConfirmRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, idempotency_key: 'k1', item_ids: ['it-1'] })
      }),
      env
    });
    assert.equal(noConfirmRes.status, 400);

    // Missing idempotency_key -> 400
    const noKeyRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, confirmed: true, item_ids: ['it-1'] })
      }),
      env
    });
    assert.equal(noKeyRes.status, 400);

    // Fail-closed when live adapter flag is explicitly false -> 503 + intent/outcome audit rows
    const failClosedRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, confirmed: true, idempotency_key: 'k-fc', item_ids: ['it-1'] })
      }),
      env: { ...env, EBAY_PROMOTIONS_LIVE_ADAPTER_READY: 'false' }
    });
    assert.equal(failClosedRes.status, 503);
    assert.equal(db.auditRows.length, 2);

    // Mock adapter apply + idempotency replay + zero sales mutation
    let adapterCalls = 0;
    const applyRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, confirmed: true, idempotency_key: 'k-ok', item_ids: ['it-1'] })
      }),
      env,
      applyAdapter: async () => { adapterCalls += 1; return { ok: true, http_status: 200 }; }
    });
    assert.equal(applyRes.status, 200);
    assert.equal(adapterCalls, 1);
    assert.equal(db.itemMap.get('it-1').ebay_promoted_rate, 5);
    assert.equal(db.salesMap.get('sale-1').promoted_listing_fee, 1.25);

    const replayRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, confirmed: true, idempotency_key: 'k-ok', item_ids: ['it-1'] })
      }),
      env,
      applyAdapter: async () => { adapterCalls += 1; return { ok: true, http_status: 200 }; }
    });
    const replayData = await replayRes.json();
    assert.equal(replayRes.status, 200);
    assert.equal(replayData.idempotent_replay, true);
    assert.equal(adapterCalls, 1);

    // Sold / state drift -> 409
    db.itemMap.get('it-1').status = 'Sold';
    const soldRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ preview_token: previewData.preview_token, confirmed: true, idempotency_key: 'k-sold', item_ids: ['it-1'] })
      }),
      env,
      applyAdapter: async () => ({ ok: true })
    });
    assert.equal(soldRes.status, 409);
  });

  it('7. remediates tokenHelper (scope gate, 15s timeout, no sibling rate fallback) and create-listing (no silent 2% enroll)', async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (url) => {
      calls += 1;
      const u = String(url);
      if (u.includes('/ad_campaign?limit=50')) {
        return new Response(JSON.stringify({ campaigns: [{ campaignId: 'c1' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/ad?listing_id=999')) {
        return new Response(JSON.stringify({ ads: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/ad?limit=200')) {
        return new Response(JSON.stringify({ ads: [{ listingId: 'OTHER-LISTING', bidPercentage: '9.5' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const skipped = await discoverPromotedRateViaMarketing({}, 'tok', '999', new Map(), { scopes: EBAY_SCOPE_SELL_MARKETING_READONLY });
      assert.equal(skipped.rate, null);
      assert.equal(calls, 0);

      const noSibling = await discoverPromotedRateViaMarketing({}, 'tok', '999', new Map(), { scopes: EBAY_SCOPE_SELL_MARKETING });
      assert.equal(noSibling.rate, null);
      assert.ok(calls >= 2);
    } finally {
      globalThis.fetch = origFetch;
    }

    const createSrc = fs.readFileSync(path.join(ROOT, 'functions/api/ebay/create-listing.js'), 'utf8');
    assert.equal(createSrc.includes('body.enroll_promoted === true'), true);
    assert.equal(createSrc.includes('isPromotionsActionsEnabled(env)'), true);
    assert.equal(createSrc.includes('hasSellMarketingWriteScope('), true);
    assert.equal(createSrc.includes('AbortSignal.timeout(5000)'), false);
    assert.equal(typeof createListingPost, 'function');
  });

  it('8. redacts secrets, tokens, cookies, preview_token, and buyer PII in structured logs', () => {
    const lines = [];
    const origLog = console.log;
    console.log = (msg) => lines.push(String(msg));
    try {
      logPromotionEvent('info', {
        correlation_id: 'corr-1',
        action: 'set_rate',
        outcome: 'previewed',
        below_floor: true,
        item_count: 2,
        duration_ms: 12,
        access_token: 'secret-token',
        cookie: 'auth_token=abc',
        preview_token: 'pt-xyz',
        buyer_handle: 'buyer123',
        idempotency_key: 'idem-secret'
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.scope, 'ebay_promotions');
    assert.equal(parsed.access_token, undefined);
    assert.equal(parsed.cookie, undefined);
    assert.equal(parsed.preview_token, undefined);
    assert.equal(parsed.buyer_handle, undefined);
    assert.equal(parsed.idempotency_key, undefined);
  });

  it('9. renders plain-English zero-new-tab UI across EditTabListing, BulkActionBar, and FeesPayoutsTab', async () => {
    assert.equal(ITEM_MODAL_TABS.length, 6);
    const salesSrc = fs.readFileSync(path.join(ROOT, 'src/components/SalesLogView.jsx'), 'utf8');
    const opsTabsMatch = salesSrc.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(opsTabsMatch);
    assert.equal((opsTabsMatch[1].match(/\{\s*id:/g) || []).length, 5);
    const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/components/SettingsView.jsx'), 'utf8');
    const settingsTabsMatch = settingsSrc.match(/const TABS = \[([\s\S]*?)\];/);
    assert.ok(settingsTabsMatch);
    assert.equal((settingsTabsMatch[1].match(/\{\s*id:/g) || []).length, 5);

    const server = await createServer({
      root: ROOT,
      configFile: false,
      logLevel: 'silent',
      plugins: [react()],
      server: { middlewareMode: true, ws: false }
    });
    try {
      const { PromotedListingsPanel } = await server.ssrLoadModule('/src/components/edit/EditTabListing.jsx');
      const { BulkActionBar } = await server.ssrLoadModule('/src/components/inventory/BulkActionBar.jsx');
      const { FeesPayoutsTab } = await server.ssrLoadModule('/src/components/operations/FeesPayoutsTab.jsx');

      const panelHtml = renderToStaticMarkup(React.createElement(PromotedListingsPanel, {
        item: { id: 'it-1', ebay_listing_id: '123456789012', status: 'Listed' },
        form: { ebay_listing_id: '123456789012', status: 'Listed' },
        promotedRate: 4,
        initialCapabilities: { promotions_write: false, actions_enabled: false }
      }));
      assert.match(panelHtml, /Available after updating eBay permissions/);
      assert.match(panelHtml, /Refresh from eBay/);
      assert.match(panelHtml, /Preview ad rate change/);
      assert.equal(panelHtml.includes('sell.marketing'), false);
      assert.equal(panelHtml.includes('\u2014'), false);
      assert.equal(/Phase 2\.4|Tranche 2\.4/i.test(panelHtml), false);

      const bulkHtml = renderToStaticMarkup(React.createElement(BulkActionBar, {
        selectedIds: ['it-1'],
        onClearSelection: () => {},
        onApplied: () => {}
      }));
      assert.match(bulkHtml, /Promoted Ad Rate/);
      assert.equal(bulkHtml.includes('\u2014'), false);

      const feesHtml = renderToStaticMarkup(React.createElement(FeesPayoutsTab, {}));
      assert.equal(feesHtml.includes('sell.marketing'), false);
      assert.equal(feesHtml.includes('\u2014'), false);
    } finally {
      await server.close();
    }
  });

  it('10. summary and payouts include capabilities.promotions without outbound calls', async () => {
    const db = createMockDb({ scopes: '' });
    const env = makeEnv({ db, enabled: 'false' });
    const cookie = await createSignedAuthCookie('user-1');

    let outboundCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { outboundCalls += 1; throw new Error('unexpected fetch'); };
    try {
      const sumRes = await onRequestSummary({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/summary', { headers: { Cookie: cookie } }),
        env
      });
      const sumData = await sumRes.json();
      assert.equal(sumRes.status, 200);
      assert.equal(sumData.capabilities.promotions.promotions_write, false);
      assert.equal(sumData.promotion_messages.promotions, PROMOTIONS_PERMISSION_REQUIRED_MSG);

      const payRes = await onRequestPayouts({
        request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/payouts', { headers: { Cookie: cookie } }),
        env
      });
      const payData = await payRes.json();
      assert.equal(payRes.status, 200);
      assert.equal(payData.capabilities.promotions.promotions_write, false);
      assert.equal(outboundCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('11. follows `next` pagination past 200 ads, breaks cycles, and rejects cross-origin `next` URLs', async () => {
    const requestedUrls = [];
    const page1Ads = Array.from({ length: 200 }, (_, i) => ({
      adId: `ad-${i + 1}`,
      listingId: `10000000${String(i + 1).padStart(4, '0')}`,
      bidPercentage: '2.0',
      inventoryReferenceId: null,
      inventoryReferenceType: null
    }));
    const page2Ads = [
      {
        adId: 'ad-201',
        listingId: '999999999201',
        bidPercentage: '4.5',
        inventoryReferenceId: null,
        inventoryReferenceType: null
      }
    ];

    const res = await fetchAllCampaignAds({
      mktBase: 'https://api.ebay.com',
      accessToken: 'tok',
      campaignId: '166661597016',
      fetchFn: async (url, opts) => {
        requestedUrls.push(String(url));
        assert.ok(opts?.signal);
        if (String(url).includes('offset=200')) {
          return new Response(JSON.stringify({ ads: page2Ads, total: 201 }), { status: 200 });
        }
        return new Response(JSON.stringify({
          ads: page1Ads,
          total: 201,
          next: 'https://api.ebay.com/sell/marketing/v1/ad_campaign/166661597016/ad?limit=200&offset=200'
        }), { status: 200 });
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.pages_fetched, 2);
    assert.equal(res.ads.length, 201);
    assert.equal(res.truncated, false);
    assert.equal(res.adsByListing['999999999201'].bidPercentage, 4.5);
    assert.equal(requestedUrls.length, 2);

    // Cycle guard
    let cycleCalls = 0;
    const cycleRes = await fetchAllCampaignAds({
      mktBase: 'https://api.ebay.com',
      accessToken: 'tok',
      campaignId: '166661597016',
      fetchFn: async () => {
        cycleCalls += 1;
        return new Response(JSON.stringify({
          ads: [{ adId: 'ad-1', listingId: '111', bidPercentage: '2.0' }],
          next: 'https://api.ebay.com/sell/marketing/v1/ad_campaign/166661597016/ad?limit=200'
        }), { status: 200 });
      }
    });
    assert.equal(cycleRes.ok, true);
    assert.equal(cycleCalls, 1);

    // Cross-origin next URL rejected
    const crossCalls = [];
    const crossRes = await fetchAllCampaignAds({
      mktBase: 'https://api.ebay.com',
      accessToken: 'tok',
      campaignId: '166661597016',
      fetchFn: async (url) => {
        crossCalls.push(String(url));
        return new Response(JSON.stringify({
          ads: [{ adId: 'ad-1', listingId: '111', bidPercentage: '2.0' }],
          next: 'https://evil.example/steal-token'
        }), { status: 200 });
      }
    });
    assert.equal(crossCalls.length, 1);
    assert.equal(crossRes.truncated, true);
  });

  it('12. formats/parses bidPercentage strings (.toFixed(1)) and tolerates missing adStatus', () => {
    assert.equal(formatEbayBidPercentage(2), '2.0');
    assert.equal(formatEbayBidPercentage(9.54), '9.5');
    assert.equal(formatEbayBidPercentage('7'), '7.0');
    assert.equal(formatEbayBidPercentage(-1), null);
    assert.equal(formatEbayBidPercentage('bad'), null);

    assert.equal(parseEbayBidPercentage('2.0'), 2);
    assert.equal(parseEbayBidPercentage('9.0'), 9);
    assert.equal(parseEbayBidPercentage('0.0'), null);
    assert.equal(parseEbayBidPercentage(''), null);

    const probeAd = {
      adId: 'ad-probe-1',
      listingId: '336816297681',
      bidPercentage: '2.0',
      inventoryReferenceId: null,
      inventoryReferenceType: null
    };
    const normalized = normalizeMarketingAd(probeAd);
    assert.deepEqual(normalized, {
      adId: 'ad-probe-1',
      listingId: '336816297681',
      bidPercentage: 2,
      bidPercentageRaw: '2.0'
    });
  });

  it('13. separates campaign default rate ("9.0") from per-ad overrides ("2.0") in discoverPromotedRateViaMarketing', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/ad_campaign?limit=50')) {
        return new Response(JSON.stringify({
          campaigns: [{
            campaignId: '166661597016',
            campaignStatus: 'RUNNING',
            marketplaceId: 'EBAY_US',
            fundingStrategy: {
              fundingModel: 'COST_PER_SALE',
              adRateStrategy: 'FIXED',
              bidPercentage: '9.0'
            }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('listing_id=111')) {
        return new Response(JSON.stringify({
          ads: [{
            adId: 'ad-111',
            listingId: '111',
            bidPercentage: '2.0',
            inventoryReferenceId: null,
            inventoryReferenceType: null
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('listing_id=222')) {
        return new Response(JSON.stringify({ ads: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/ad?limit=200&offset=200')) {
        return new Response(JSON.stringify({
          ads: [{
            adId: 'ad-333',
            listingId: '333',
            bidPercentage: '6.5',
            inventoryReferenceId: null,
            inventoryReferenceType: null
          }],
          total: 201
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/ad?limit=200')) {
        return new Response(JSON.stringify({
          ads: [{
            adId: 'ad-111',
            listingId: '111',
            bidPercentage: '2.0',
            inventoryReferenceId: null,
            inventoryReferenceType: null
          }],
          total: 201,
          next: 'https://api.ebay.com/sell/marketing/v1/ad_campaign/166661597016/ad?limit=200&offset=200'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const cache = new Map();
      const enrolled = await discoverPromotedRateViaMarketing({}, 'tok', '111', cache, { scopes: EBAY_SCOPE_SELL_MARKETING });
      assert.equal(enrolled.rate, 2);
      assert.equal(enrolled.source, 'ad_level');
      assert.equal(enrolled.campaignDefaultRate, 9);

      const unenrolled = await discoverPromotedRateViaMarketing({}, 'tok', '222', cache, { scopes: EBAY_SCOPE_SELL_MARKETING });
      assert.equal(unenrolled.rate, null);
      assert.equal(unenrolled.source, null);
      assert.equal(unenrolled.campaignDefaultRate, 9);

      const page2Item = await discoverPromotedRateViaMarketing({}, 'tok', '333', cache, { scopes: EBAY_SCOPE_SELL_MARKETING });
      assert.equal(page2Item.rate, 6.5);
      assert.equal(page2Item.source, 'ad_level');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('14. dispatches REST v1 live adapter for set_rate, enroll, and remove with string bidPercentage, audit rows, and zero sales edits', async () => {
    const items = [
      { id: 'it-upd', user_id: 'user-1', status: 'Listed', ebay_listing_id: '111', current_list_price: 50, true_total_cost: 10, est_shipping_cost: 7, ebay_promoted_rate: 2 },
      { id: 'it-new', user_id: 'user-1', status: 'Listed', ebay_listing_id: '222', current_list_price: 50, true_total_cost: 10, est_shipping_cost: 7, ebay_promoted_rate: 0 }
    ];
    const kv = createMockKv();
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_MARKETING,
      items,
      sales: [{ id: 'sale-1', promoted_listing_fee: 1.25 }]
    });
    const env = makeEnv({ db, kv, enabled: 'true' });
    const cookie = await createSignedAuthCookie('user-1');

    const recordedRequests = [];
    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      const method = opts.method || 'GET';
      const parsedBody = opts.body ? JSON.parse(opts.body) : null;
      recordedRequests.push({ url: u, method, body: parsedBody, hasSignal: Boolean(opts.signal) });

      if (method === 'GET' && u.includes('/ad_campaign?limit=25')) {
        return new Response(JSON.stringify({
          campaigns: [{
            campaignId: '166661597016',
            campaignStatus: 'RUNNING',
            marketplaceId: 'EBAY_US',
            fundingStrategy: { fundingModel: 'COST_PER_SALE', adRateStrategy: 'FIXED', bidPercentage: '9.0' }
          }]
        }), { status: 200 });
      }
      if (method === 'GET' && u.includes('/ad?limit=200')) {
        return new Response(JSON.stringify({
          ads: [{
            adId: 'ad-111',
            listingId: '111',
            bidPercentage: '2.0',
            inventoryReferenceId: null,
            inventoryReferenceType: null
          }],
          total: 1
        }), { status: 200 });
      }
      if (method === 'POST' && u.endsWith('/ad/ad-111/update_bid')) {
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && u.endsWith('/ad_campaign/166661597016/ad')) {
        return new Response(JSON.stringify({ adId: 'ad-222' }), { status: 201 });
      }
      if (method === 'DELETE' && u.endsWith('/ad/ad-111')) {
        return new Response(null, { status: 204 });
      }
      return new Response('{}', { status: 404 });
    };

    const previewRes = await onRequestPromotionsPreview({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ item_ids: ['it-upd', 'it-new'], action: 'set_rate', proposed_rate_pct: 5 })
      }),
      env
    });
    const previewData = await previewRes.json();
    assert.equal(previewRes.status, 200);

    const applyRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          preview_token: previewData.preview_token,
          confirmed: true,
          idempotency_key: 'live-24b-set-rate',
          item_ids: ['it-upd', 'it-new']
        })
      }),
      env,
      fetchFn: mockFetch,
      getAccessToken: async () => 'mock-access-token'
    });
    assert.equal(applyRes.status, 200);
    assert.equal(db.salesMap.get('sale-1').promoted_listing_fee, 1.25);

    const updReq = recordedRequests.find(r => r.url.endsWith('/ad/ad-111/update_bid'));
    assert.ok(updReq);
    assert.equal(updReq.method, 'POST');
    assert.equal(updReq.body.bidPercentage, '5.0');
    assert.equal(typeof updReq.body.bidPercentage, 'string');
    assert.equal(updReq.hasSignal, true);

    const createReq = recordedRequests.find(r => r.url.endsWith('/ad_campaign/166661597016/ad') && r.method === 'POST');
    assert.ok(createReq);
    assert.deepEqual(createReq.body, { listingId: '222', bidPercentage: '5.0' });
    assert.equal(createReq.hasSignal, true);

    // remove action: existing ad -> DELETE, unenrolled ad -> already_removed no-op
    const removeRes = await executeEbayPromotionWriteAdapter({
      mktBase: 'https://api.ebay.com',
      accessToken: 'mock-access-token',
      items,
      claims: { action: 'remove', campaign_id: '166661597016', proposed_rate_pct: 0 },
      fetchFn: mockFetch
    });
    assert.equal(removeRes.ok, true);
    assert.equal(removeRes.results[0].operation, 'deleted');
    assert.equal(removeRes.results[1].operation, 'already_removed');
    assert.ok(recordedRequests.some(r => r.method === 'DELETE' && r.url.endsWith('/ad/ad-111')));

    // Kill switch off -> 503 with 0 outbound calls
    const beforeLen = recordedRequests.length;
    const ksRes = await onRequestPromotionsApply({
      request: new Request('https://techtrekgt.com/outpost/api/ebay/operations/promotions/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          preview_token: previewData.preview_token,
          confirmed: true,
          idempotency_key: 'live-24b-ks',
          item_ids: ['it-upd', 'it-new']
        })
      }),
      env: { ...env, EBAY_PROMOTIONS_ACTIONS_ENABLED: 'false' },
      fetchFn: mockFetch,
      getAccessToken: async () => 'mock-access-token'
    });
    assert.equal(ksRes.status, 503);
    assert.equal(recordedRequests.length, beforeLen);
  });

  it('15. keeps wrangler.jsonc EBAY_PROMOTIONS_ACTIONS_ENABLED set to "false"', () => {
    const wranglerText = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
    assert.match(wranglerText, /"EBAY_PROMOTIONS_ACTIONS_ENABLED"\s*:\s*"false"/);
  });
});
