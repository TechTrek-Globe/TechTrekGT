import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  SHIPPING_PERMISSION_REQUIRED_MSG,
  SHIPPING_PREVIEW_TOKEN_TTL_MS,
  evaluateShippingCapabilities,
  normalizeCarrierCode,
  validateTrackingNumber,
  hashTrackingNumber,
  hashShippingOrderState,
  createShippingPreviewToken,
  verifyShippingPreviewToken,
  logShippingEvent
} from '../functions/utils/shippingControl.js';
import {
  EBAY_SCOPE_SELL_FULFILLMENT,
  EBAY_SCOPE_SELL_FULFILLMENT_READONLY,
  EBAY_SCOPE_COMMERCE_SHIPPING
} from '../functions/utils/ebayScopes.js';
import {
  onRequestSummary,
  onRequestOrders,
  onRequestShippingSync,
  onRequestShippingPreview,
  onRequestShippingApply
} from '../functions/api/ebay/operations.js';
import { ATTENTION_RULES, evaluateAttentionRules } from '../functions/utils/attentionEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = fs.realpathSync.native(path.resolve(__dirname, '..'));

async function createSignedAuthCookie(userId = 'user-1', secret = 'test-secret-phase22') {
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
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, val);
    }
  };
}

function createMockDb({
  userId = 'user-1',
  scopes = '',
  orders = [],
  fulfillments = [],
  sales = [],
  items = [],
  syncSettings = { track_shipping_package: 0, track_storage_location: 0 }
} = {}) {
  const state = {
    orders: orders.map(o => ({ ...o })),
    fulfillments: fulfillments.map(f => ({ ...f })),
    sales: sales.map(s => ({ ...s })),
    items: items.map(i => ({ ...i })),
    syncSettings: { ...syncSettings },
    auditRows: []
  };

  function makeStmt(sql) {
    let bound = [];
    const stmt = {
      sql,
      bind(...args) {
        bound = args;
        return stmt;
      },
      async first() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM users WHERE id = ?')) {
          return { id: bound[0], email: 'owner@test.local', name: 'Owner', status: 'Active', role: 'user', token_version: 1, email_verified: 1 };
        }
        if (s.includes('SELECT scopes FROM ebay_oauth_tokens')) {
          return bound[0] === userId ? { scopes } : null;
        }
        if (s.includes('FROM ebay_orders WHERE (id = ? OR ebay_order_id = ?) AND user_id = ?')) {
          return state.orders.find(o => (o.id === bound[0] || o.ebay_order_id === bound[1]) && o.user_id === bound[2]) || null;
        }
        if (s.includes('FROM ebay_orders WHERE id = ? AND user_id = ?')) {
          return state.orders.find(o => o.id === bound[0] && o.user_id === bound[1]) || null;
        }
        if (s.includes('FROM outpost_sync_settings')) {
          return state.syncSettings;
        }
        return null;
      },
      async all() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('SELECT COUNT(*) AS total FROM ebay_orders')) {
          return { results: [{ total: state.orders.filter(o => o.user_id === bound[0]).length }] };
        }
        if (s.includes('FROM ebay_orders eo')) {
          return { results: state.orders.filter(o => o.user_id === bound[0]) };
        }
        if (s.includes('SELECT ebay_order_id, order_payment_status')) {
          return { results: state.orders.filter(o => o.user_id === bound[0]) };
        }
        if (s.includes('FROM ebay_order_fulfillments')) {
          if (s.includes('AND ebay_order_id = ?')) {
            return { results: state.fulfillments.filter(f => f.user_id === bound[0] && f.ebay_order_id === bound[1]) };
          }
          return { results: state.fulfillments.filter(f => f.user_id === bound[0]) };
        }
        if (s.includes('FROM ebay_funds_snapshots')) {
          return { results: [{ capabilities_json: '{}' }] };
        }
        return { results: [] };
      },
      async run() {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('INSERT INTO sync_audit')) {
          state.auditRows.push({ sql: s, binds: [...bound] });
          return { meta: { changes: 1 } };
        }
        if (s.startsWith('INSERT INTO ebay_order_fulfillments')) {
          const [id, uid, oid, fid, tracking, carrier, shippedDate, lineItemsJson] = bound;
          const idx = state.fulfillments.findIndex(f => f.user_id === uid && f.ebay_order_id === oid && f.fulfillment_id === fid);
          const row = {
            id,
            user_id: uid,
            ebay_order_id: oid,
            fulfillment_id: fid,
            tracking_number: tracking,
            shipping_carrier_code: carrier,
            shipped_date: shippedDate,
            line_items_json: lineItemsJson
          };
          if (idx >= 0) state.fulfillments[idx] = row;
          else state.fulfillments.push(row);
          return { meta: { changes: 1 } };
        }
        if (s.startsWith("UPDATE ebay_orders SET order_fulfillment_status = 'FULFILLED'")) {
          const [id, uid] = bound;
          const row = state.orders.find(o => o.id === id && o.user_id === uid);
          if (row) {
            row.order_fulfillment_status = 'FULFILLED';
            row.tracking_synced_at = new Date().toISOString();
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (s.startsWith('UPDATE ebay_orders SET tracking_synced_at')) {
          const [uid, oid] = bound;
          const row = state.orders.find(o => o.user_id === uid && o.ebay_order_id === oid);
          if (row) row.tracking_synced_at = new Date().toISOString();
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      }
    };
    return stmt;
  }

  return {
    state,
    prepare: makeStmt,
    async batch(stmts) {
      const out = [];
      for (const st of stmts) {
        if (st.sql.trim().toUpperCase().startsWith('SELECT')) {
          out.push(await st.all());
        } else {
          out.push(await st.run());
        }
      }
      return out;
    }
  };
}

describe('Phase 2.2A Shipping & Fulfillment Workflow', () => {
  let viteServer;
  let shippingTabMod;

  before(async () => {
    viteServer = await createServer({
      root: ROOT,
      configFile: false,
      logLevel: 'silent',
      plugins: [react()],
      server: { middlewareMode: true },
      appType: 'custom'
    });
    shippingTabMod = await viteServer.ssrLoadModule('/src/components/operations/ShippingQueueTab.jsx');
  });

  after(async () => {
    if (viteServer) await viteServer.close();
  });

  it('1. distinguishes sell.fulfillment, sell.fulfillment.readonly, and commerce.shipping with 0 outbound calls when ungranted', async () => {
    const readOnlyCaps = evaluateShippingCapabilities(EBAY_SCOPE_SELL_FULFILLMENT_READONLY, {
      EBAY_SHIPPING_ACTIONS_ENABLED: 'false'
    });
    assert.deepEqual(readOnlyCaps, {
      fulfillment_read: true,
      fulfillment_write: false,
      shipping_labels: false,
      label_quotes_live: false,
      actions_enabled: false
    });

    const fullCaps = evaluateShippingCapabilities(
      `${EBAY_SCOPE_SELL_FULFILLMENT} ${EBAY_SCOPE_COMMERCE_SHIPPING}`,
      { EBAY_SHIPPING_ACTIONS_ENABLED: 'true' }
    );
    assert.deepEqual(fullCaps, {
      fulfillment_read: true,
      fulfillment_write: true,
      shipping_labels: true,
      label_quotes_live: false,
      actions_enabled: true
    });

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error('Unexpected outbound fetch');
    };

    try {
      const secret = 'test-secret-phase22';
      const cookie = await createSignedAuthCookie('user-1', secret);
      const db = createMockDb({
        scopes: '',
        orders: [{
          id: 'ord_row_1',
          user_id: 'user-1',
          ebay_order_id: '12-34567-89012',
          order_payment_status: 'PAID',
          order_fulfillment_status: 'NOT_STARTED',
          cancel_state: 'NONE_REQUESTED',
          gross_item_amount: 45,
          title_snapshot: 'Test Signed Bat'
        }]
      });
      const env = { DB: db, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'false' };

      // GET /orders stays readable with degraded_message and 0 outbound calls even with backfill=1
      const ordersRes = await onRequestOrders({
        request: new Request('https://techtrekgt.com/api/ebay/operations/orders?from=2025-01-01&backfill=1', {
          headers: { Cookie: cookie }
        }),
        env
      });
      assert.equal(ordersRes.status, 200);
      const ordersBody = await ordersRes.json();
      assert.equal(ordersBody.degraded, true);
      assert.equal(ordersBody.degraded_message, SHIPPING_PERMISSION_REQUIRED_MSG);
      assert.equal(ordersBody.capabilities.shipping.fulfillment_read, false);
      assert.equal(ordersBody.orders.length, 1);

      // GET /summary includes shipping capabilities
      const summaryRes = await onRequestSummary({
        request: new Request('https://techtrekgt.com/api/ebay/operations/summary', {
          headers: { Cookie: cookie }
        }),
        env
      });
      assert.equal(summaryRes.status, 200);
      const summaryBody = await summaryRes.json();
      assert.equal(summaryBody.capabilities.shipping.fulfillment_read, false);
      assert.equal(summaryBody.degraded_message, SHIPPING_PERMISSION_REQUIRED_MSG);

      // POST /shipping/sync returns 200 degraded with 0 outbound calls
      const syncRes = await onRequestShippingSync({
        request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/sync', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        }),
        env
      });
      assert.equal(syncRes.status, 200);
      const syncBody = await syncRes.json();
      assert.equal(syncBody.synced, false);
      assert.equal(syncBody.available, false);
      assert.equal(syncBody.message, SHIPPING_PERMISSION_REQUIRED_MSG);
      assert.equal(syncBody.orders.length, 1);

      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('2. contains zero sell.logistics, Trading XML, or Production Marketplace Insights URLs/scopes', () => {
    const files = [
      'functions/utils/shippingControl.js',
      'functions/api/ebay/operations.js',
      'functions/utils/ebayOperations.js',
      'src/components/operations/ShippingQueueTab.jsx'
    ];
    for (const rel of files) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      assert.equal(/sell\.logistics/i.test(code), false, `${rel} must not reference sell.logistics`);
      assert.equal(/\/sell\/logistics\//i.test(code), false, `${rel} must not call /sell/logistics/`);
      assert.equal(/\b(?:CompleteSale|GetOrders)\b|api\.dll/i.test(code), false, `${rel} must not reference Trading XML`);
      assert.equal(/marketplace\.insights|\/buy\/marketplace_insights/i.test(code), false, `${rel} must not reference Marketplace Insights`);
    }
  });

  it('3. validates carrier allowlist, tracking format, and 5-min user-bound HMAC preview tokens', async () => {
    assert.equal(normalizeCarrierCode('usps').ok, true);
    assert.equal(normalizeCarrierCode('ups').carrier_code, 'UPS');
    assert.equal(normalizeCarrierCode('fedex').carrier_label, 'FedEx');
    assert.equal(normalizeCarrierCode('dhl').carrier_code, 'DHL');
    assert.equal(normalizeCarrierCode('OTHER').ok, false);
    assert.equal(normalizeCarrierCode('').ok, false);

    assert.equal(validateTrackingNumber('9400111899562000000002').ok, true);
    assert.equal(validateTrackingNumber('').code, 'TRACKING_REQUIRED');
    assert.equal(validateTrackingNumber('12345').code, 'TRACKING_INVALID_LENGTH');
    assert.equal(validateTrackingNumber('A'.repeat(51)).code, 'TRACKING_INVALID_LENGTH');
    assert.equal(validateTrackingNumber('OP-260727-PBHM').code, 'TRACKING_INTERNAL_REF_BLOCKED');
    assert.equal(validateTrackingNumber('Lot #12862710').code, 'TRACKING_INTERNAL_REF_BLOCKED');
    assert.equal(validateTrackingNumber('INV-12345').code, 'TRACKING_INTERNAL_REF_BLOCKED');
    assert.equal(validateTrackingNumber('940011\n189956').code, 'TRACKING_INVALID_CHARS');

    const env = { JWT_SECRET: 'test-secret-phase22' };
    const missing = await verifyShippingPreviewToken(env, '', { userId: 'u1' });
    assert.equal(missing.code, 'PREVIEW_TOKEN_MISSING');

    const trackingHash = await hashTrackingNumber('9400111899562000000002');
    const stateHash = await hashShippingOrderState({ id: 'ord1', order_fulfillment_status: 'NOT_STARTED' }, []);
    const signed = await createShippingPreviewToken(env, {
      userId: 'u1',
      orderRowId: 'ord1',
      ebayOrderId: '12-34567-89012',
      action: 'upload_tracking',
      carrierCode: 'USPS',
      trackingHash,
      shippedDate: '2026-12-29T12:00:00.000Z',
      estimatedCostUsd: 0,
      stateHash
    });

    const valid = await verifyShippingPreviewToken(env, signed.token, { userId: 'u1' });
    assert.equal(valid.ok, true);
    assert.equal(valid.claims.tracking_hash, trackingHash);
    assert.equal(signed.token.includes('9400111899562000000002'), false, 'raw tracking must not sit in preview token');

    const tampered = await verifyShippingPreviewToken(env, `${signed.token}x`, { userId: 'u1' });
    assert.equal(tampered.code, 'PREVIEW_TOKEN_INVALID');

    const wrongUser = await verifyShippingPreviewToken(env, signed.token, { userId: 'u2' });
    assert.equal(wrongUser.code, 'PREVIEW_TOKEN_MISMATCH');

    const expired = await createShippingPreviewToken(env, {
      userId: 'u1',
      orderRowId: 'ord1',
      ebayOrderId: '12-34567-89012',
      action: 'upload_tracking',
      carrierCode: 'USPS',
      trackingHash,
      shippedDate: '2026-12-29T12:00:00.000Z',
      estimatedCostUsd: 0,
      stateHash
    }, -1000);
    const expiredCheck = await verifyShippingPreviewToken(env, expired.token, { userId: 'u1' });
    assert.equal(expiredCheck.code, 'PREVIEW_TOKEN_EXPIRED');
    assert.equal(SHIPPING_PREVIEW_TOKEN_TTL_MS, 5 * 60 * 1000);
  });

  it('4. enforces kill switch (503), scope (403), confirmed (400), idempotency_key (400), KV replay, conflicts (409), and adapter-absent fail-closed (503)', async () => {
    const secret = 'test-secret-phase22';
    const cookie = await createSignedAuthCookie('user-1', secret);
    const kv = createMockKv();
    const order = {
      id: 'ord_row_1',
      user_id: 'user-1',
      ebay_order_id: '12-34567-89012',
      order_payment_status: 'PAID',
      order_fulfillment_status: 'NOT_STARTED',
      cancel_state: 'NONE_REQUESTED',
      gross_item_amount: 45,
      title_snapshot: 'Test Bat'
    };

    // Kill switch default off -> 503
    const dbFull = createMockDb({ scopes: EBAY_SCOPE_SELL_FULFILLMENT, orders: [order] });
    const disabledRes = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }),
      env: { DB: dbFull, RATE_LIMIT_KV: kv, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'false' }
    });
    assert.equal(disabledRes.status, 503);

    // Readonly scope cannot preview upload_tracking -> 403
    const dbReadOnly = createMockDb({ scopes: EBAY_SCOPE_SELL_FULFILLMENT_READONLY, orders: [order] });
    const readonlyPrev = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_row_1', carrier_code: 'USPS', tracking_number: '9400111899562000000002' })
      }),
      env: { DB: dbReadOnly, RATE_LIMIT_KV: kv, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'true' }
    });
    assert.equal(readonlyPrev.status, 403);

    // Preview success
    const envEnabled = { DB: dbFull, RATE_LIMIT_KV: kv, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'true' };
    const prevRes = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_row_1', carrier_code: 'USPS', tracking_number: '9400111899562000000002' })
      }),
      env: envEnabled
    });
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.estimated_cost_usd, 0);

    // Missing confirmed: true -> 400
    const noConfirm = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ preview_token: prevBody.preview_token, idempotency_key: 'idem-1' })
      }),
      env: envEnabled
    });
    assert.equal(noConfirm.status, 400);

    // Missing idempotency_key -> 400
    const noIdem = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ preview_token: prevBody.preview_token, confirmed: true })
      }),
      env: envEnabled
    });
    assert.equal(noIdem.status, 400);

    // Adapter absent -> fails closed 503
    const noAdapter = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preview_token: prevBody.preview_token,
          confirmed: true,
          idempotency_key: 'idem-absent',
          carrier_code: 'USPS',
          tracking_number: '9400111899562000000002'
        })
      }),
      env: envEnabled
    });
    assert.equal(noAdapter.status, 503);

    // Mock adapter apply + idempotent KV replay
    let adapterCalls = 0;
    const applyAdapter = async () => {
      adapterCalls++;
      return { ok: true, http_status: 201, fulfillment_id: 'ful-mock-1' };
    };
    const applyRes = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preview_token: prevBody.preview_token,
          confirmed: true,
          idempotency_key: 'idem-ok-1',
          carrier_code: 'USPS',
          tracking_number: '9400111899562000000002'
        })
      }),
      env: envEnabled,
      applyAdapter
    });
    assert.equal(applyRes.status, 200);
    assert.equal(adapterCalls, 1);

    const replayRes = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preview_token: prevBody.preview_token,
          confirmed: true,
          idempotency_key: 'idem-ok-1',
          carrier_code: 'USPS',
          tracking_number: '9400111899562000000002'
        })
      }),
      env: envEnabled,
      applyAdapter
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotent_replay, true);
    assert.equal(adapterCalls, 1);

    // Duplicate tracking preview -> 409
    const dupPrev = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_row_1', carrier_code: 'USPS', tracking_number: '9400111899562000000002' })
      }),
      env: envEnabled
    });
    assert.equal(dupPrev.status, 409);

    // Cancelled order preview -> 409
    const dbCancel = createMockDb({
      scopes: EBAY_SCOPE_SELL_FULFILLMENT,
      orders: [{ ...order, id: 'ord_cancel', cancel_state: 'CANCELED' }]
    });
    const cancelPrev = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_cancel', carrier_code: 'USPS', tracking_number: '9400111899562000000009' })
      }),
      env: { DB: dbCancel, RATE_LIMIT_KV: kv, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'true' }
    });
    assert.equal(cancelPrev.status, 409);
  });

  it('5. writes sync_audit intent/outcome rows and makes zero silent auction_sales or auction_items mutations', async () => {
    const secret = 'test-secret-phase22';
    const cookie = await createSignedAuthCookie('user-1', secret);
    const kv = createMockKv();
    const saleSnap = { id: 'sale_1', actual_shipping_cost: 6.50, net_profit: 30.00 };
    const itemSnap = { id: 'item_1', status: 'Sold' };
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_FULFILLMENT,
      orders: [{
        id: 'ord_audit_1',
        user_id: 'user-1',
        ebay_order_id: '99-88888-77777',
        item_id: 'item_1',
        sale_id: 'sale_1',
        order_payment_status: 'PAID',
        order_fulfillment_status: 'NOT_STARTED',
        cancel_state: 'NONE_REQUESTED'
      }],
      sales: [saleSnap],
      items: [itemSnap]
    });
    const env = { DB: db, RATE_LIMIT_KV: kv, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'true' };

    const prevRes = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_audit_1', carrier_code: 'UPS', tracking_number: '1Z999AA10123456784' })
      }),
      env
    });
    const prevBody = await prevRes.json();

    const applyRes = await onRequestShippingApply({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/apply', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preview_token: prevBody.preview_token,
          confirmed: true,
          idempotency_key: 'idem-audit-1',
          carrier_code: 'UPS',
          tracking_number: '1Z999AA10123456784'
        })
      }),
      env,
      applyAdapter: async () => ({ ok: true, http_status: 201, fulfillment_id: 'ful-ups-1' })
    });
    assert.equal(applyRes.status, 200);
    assert.equal(db.state.orders[0].order_fulfillment_status, 'FULFILLED');
    assert.equal(db.state.fulfillments.length, 1);
    assert.deepEqual(db.state.sales[0], saleSnap);
    assert.deepEqual(db.state.items[0], itemSnap);

    const phases = db.state.auditRows.map(r => r.binds.includes('intent') ? 'intent' : (r.binds.includes('outcome') ? 'outcome' : 'other'));
    assert.ok(phases.includes('intent'));
    assert.ok(phases.includes('outcome'));
    for (const row of db.state.auditRows) {
      assert.equal(JSON.stringify(row.binds).includes('1Z999AA10123456784'), false, 'audit rows must not store raw tracking number');
    }
  });

  it('6. keeps Migration 0031 toggles (track_shipping_package=0, track_storage_location=0) strictly independent', async () => {
    const secret = 'test-secret-phase22';
    const cookie = await createSignedAuthCookie('user-1', secret);
    const db = createMockDb({
      scopes: EBAY_SCOPE_SELL_FULFILLMENT,
      orders: [{
        id: 'ord_m31',
        user_id: 'user-1',
        ebay_order_id: '11-22222-33333',
        order_payment_status: 'PAID',
        order_fulfillment_status: 'NOT_STARTED',
        cancel_state: 'NONE_REQUESTED'
      }],
      syncSettings: { track_shipping_package: 0, track_storage_location: 0 }
    });
    const env = { DB: db, JWT_SECRET: secret, EBAY_SHIPPING_ACTIONS_ENABLED: 'false' };

    const ordersRes = await onRequestOrders({
      request: new Request('https://techtrekgt.com/api/ebay/operations/orders', {
        headers: { Cookie: cookie }
      }),
      env
    });
    assert.equal(ordersRes.status, 200);
    const ordersBody = await ordersRes.json();
    assert.equal(ordersBody.capabilities.shipping.fulfillment_read, true);
    assert.equal(ordersBody.capabilities.shipping.fulfillment_write, true);
    assert.equal(ordersBody.orders.length, 1);

    const prevRes = await onRequestShippingPreview({
      request: new Request('https://techtrekgt.com/api/ebay/operations/shipping/preview', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: 'ord_m31', carrier_code: 'USPS', tracking_number: '9400111899562000000055' })
      }),
      env
    });
    assert.equal(prevRes.status, 200);
  });

  it('7. redacts structured JSON logs strictly to allowlisted fields', () => {
    const captured = [];
    const origLog = console.log;
    console.log = (line) => captured.push(line);
    try {
      logShippingEvent('info', {
        correlation_id: 'corr-shp-1',
        action: 'preview',
        carrier_code: 'USPS',
        outcome: 'previewed',
        fetched_count: 2,
        duration_ms: 19,
        buyer_handle: 'secret_buyer',
        tracking_number: '9400111899562000000002',
        preview_token: 'tok.secret',
        cookie: 'auth_token=abc'
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(captured.length, 1);
    const parsed = JSON.parse(captured[0]);
    assert.equal(parsed.scope, 'ebay_shipping');
    assert.equal(parsed.correlation_id, 'corr-shp-1');
    assert.equal(parsed.carrier_code, 'USPS');
    assert.equal('buyer_handle' in parsed, false);
    assert.equal('tracking_number' in parsed, false);
    assert.equal('preview_token' in parsed, false);
    assert.equal('cookie' in parsed, false);
  });

  it('8. renders plain-English ShippingQueueTab SSR with zero banned terms, zero em dashes, and OPS_TABS === 5', () => {
    const { ShippingQueueTab } = shippingTabMod;
    const html = renderToStaticMarkup(React.createElement(ShippingQueueTab, {
      initialOrders: [{
        id: 'ord_ssr_1',
        ebay_order_id: '12-34567-89012',
        item_name: 'Signed Baseball Bat',
        order_payment_status: 'PAID',
        order_fulfillment_status: 'NOT_STARTED',
        cancel_state: 'NONE_REQUESTED',
        gross_item_amount: 120,
        shipments: [],
        seller_hub_url: 'https://www.ebay.com/sh/ord/details?orderid=12-34567-89012'
      }],
      initialCapabilities: {
        fulfillment_read: false,
        fulfillment_write: false,
        shipping_labels: false,
        label_quotes_live: false,
        actions_enabled: false
      }
    }));

    assert.ok(html.includes('$0.00'));
    assert.ok(html.includes('Refresh tracking'));
    assert.ok(html.includes('Add tracking'));
    assert.ok(html.includes('Seller Hub'));
    assert.ok(html.includes(SHIPPING_PERMISSION_REQUIRED_MSG));
    assert.ok(html.includes('/outpost/settings?tab=integrations'));

    const src = fs.readFileSync(path.join(ROOT, 'src/components/operations/ShippingQueueTab.jsx'), 'utf8');
    assert.equal(src.includes('\u2014'), false, 'ShippingQueueTab.jsx must contain zero em dashes');
    for (const banned of [
      'commerce.shipping',
      'sell.fulfillment',
      'sell.logistics',
      'shipping_fulfillment',
      'Phase 2.2',
      'Tranche 2.2',
      'Migration 0031',
      'HMAC'
    ]) {
      assert.equal(src.includes(banned), false, `ShippingQueueTab.jsx must not display ${banned}`);
    }

    const salesSrc = fs.readFileSync(path.join(ROOT, 'src/components/SalesLogView.jsx'), 'utf8');
    const tabsBlock = salesSrc.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(tabsBlock, 'OPS_TABS declaration must exist');
    const tabIds = tabsBlock[1].match(/id:\s*'/g) || [];
    assert.equal(tabIds.length, 5, 'OPS_TABS must stay at 5');
  });

  it('9. omits buyer_handle from ORDER_SHIP_BY_OVERDUE and ORDER_SHIP_BY_SOON evidence', () => {
    const nowMs = Date.parse('2026-12-29T12:00:00Z');
    const { findings } = evaluateAttentionRules({
      items: [],
      sales: [],
      opsTablesAvailable: true,
      opsOrders: [
        {
          ebay_order_id: 'ord-over-1',
          order_payment_status: 'PAID',
          order_fulfillment_status: 'NOT_STARTED',
          cancel_state: 'NONE_REQUESTED',
          ship_by_date: '2026-12-28T12:00:00Z',
          buyer_handle: 'buyer_should_not_leak'
        },
        {
          ebay_order_id: 'ord-soon-1',
          order_payment_status: 'PAID',
          order_fulfillment_status: 'NOT_STARTED',
          cancel_state: 'NONE_REQUESTED',
          ship_by_date: '2026-12-29T20:00:00Z',
          buyer_handle: 'buyer_should_not_leak_2'
        }
      ],
      opsFulfillments: [],
      opsCases: [],
      opsOffers: [],
      opsRecons: [],
      mode: 'd1_only',
      nowMs
    });

    const overdue = findings.find(f => f.rule === ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE);
    const soon = findings.find(f => f.rule === ATTENTION_RULES.ORDER_SHIP_BY_SOON);
    assert.ok(overdue, 'Expected ORDER_SHIP_BY_OVERDUE finding');
    assert.ok(soon, 'Expected ORDER_SHIP_BY_SOON finding');
    assert.equal('buyer_handle' in overdue.evidence, false);
    assert.equal('buyer_handle' in soon.evidence, false);
  });
});
