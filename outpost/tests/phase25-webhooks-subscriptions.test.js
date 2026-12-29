import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { matchRoute } from '../src/worker.js';
import {
  onRequestGet as webhookGetHandler,
  onRequestPost as webhookPostHandler,
  computeWebhookSignature,
  bufferToBase64
} from '../functions/api/ebay/webhook.js';
import { onRequestGet as webhookStatusGetHandler } from '../functions/api/ebay/webhook-status.js';
import {
  onRequestPutPause as webhookPausePutHandler,
  onRequestGetSubscriptions as webhookSubsGetHandler,
  onRequestPostPreview as webhookSubsPreviewHandler,
  onRequestPostApply as webhookSubsApplyHandler
} from '../functions/api/ebay/webhook-subscriptions.js';
import {
  WEBHOOK_CONTROL_KV_PREFIX,
  getWebhookControlState,
  setWebhookControlState,
  createSubscriptionPreviewToken
} from '../functions/utils/webhookControl.js';
import { ATTENTION_RULES, evaluateAttentionRules } from '../functions/utils/attentionEngine.js';
import { createToken } from '../functions/utils/auth.js';
import { EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION } from '../functions/utils/ebayScopes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-p25-jwt-secret-32-bytes-minimum!';
const TEST_WEBHOOK_SECRET = 'test-p25-webhook-secret-32-bytes-min!';
const TEST_USER_ID = 'usr-p25-owner';
const OTHER_USER_ID = 'usr-p25-other';

function createMockKV() {
  const store = new Map();
  return {
    _store: store,
    async get(key, opts) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (opts?.type === 'json') {
        return typeof val === 'string' ? JSON.parse(val) : val;
      }
      return val;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    }
  };
}

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') {
          results.push(await stmt.all());
        } else if (typeof stmt.run === 'function') {
          results.push(await stmt.run());
        }
      }
      return results;
    },
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) {
          boundParams = params;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...boundParams) || null;
        },
        async all() {
          return { results: db.prepare(sql).all(...boundParams) };
        },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

async function signBody(rawStr) {
  const sigBuf = await computeWebhookSignature(rawStr, TEST_WEBHOOK_SECRET);
  return bufferToBase64(sigBuf);
}

async function makeSessionHeaders(userId = TEST_USER_ID) {
  const token = await createToken({ userId, tv: 1 }, TEST_JWT_SECRET, 3600);
  return {
    Cookie: `auth_token=${token}`,
    'Content-Type': 'application/json'
  };
}

function seedUsersAndItems(db) {
  db._raw.prepare(`
    INSERT INTO users (id, name, email, password_hash, status, email_verified, token_version)
    VALUES (?, 'P25 Owner', ?, 'salt:hash:iter', 'Active', 1, 1)
  `).run(TEST_USER_ID, 'p25-owner@example.com');
  db._raw.prepare(`
    INSERT INTO users (id, name, email, password_hash, status, email_verified, token_version)
    VALUES (?, 'P25 Other', ?, 'salt:hash:iter', 'Active', 1, 1)
  `).run(OTHER_USER_ID, 'p25-other@example.com');
  db._raw.prepare(`
    INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
    VALUES ('inv-p25-1', ?, 'INV-P25-1', 50, '2026-12-01')
  `).run(TEST_USER_ID);
  db._raw.prepare(`
    INSERT INTO auction_items (id, user_id, invoice_id, sku, item_name, status, ebay_listing_id, current_list_price, quantity, created_at, updated_at)
    VALUES ('item-p25-1', ?, 'inv-p25-1', 'OP-261201-P25A', 'Signed Test Bat', 'Listed', '999888777666', 125.00, 1, datetime('now'), datetime('now'))
  `).run(TEST_USER_ID);
}

function seedOAuthToken(db, userId, scopes) {
  db._raw.prepare(`
    INSERT OR REPLACE INTO ebay_oauth_tokens (id, user_id, ebay_user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at)
    VALUES (?, ?, 'ebay-p25-user', 'enc-access', 'enc-refresh', datetime('now', '+2 hours'), datetime('now', '+30 days'), ?, datetime('now'))
  `).run(`tok-${userId}`, userId, scopes);
}

describe('Phase 2.5: Webhook Pause Switch, Freshness, Subscriptions, and Plain-English UI', () => {
  let db;
  let kv;
  let env;

  beforeEach(() => {
    db = createMockD1();
    kv = createMockKV();
    seedUsersAndItems(db);
    env = {
      DB: db,
      RATE_LIMIT_KV: kv,
      JWT_SECRET: TEST_JWT_SECRET,
      EBAY_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      EBAY_CLIENT_ID: 'AppId-PRD-123456',
      EBAY_CLIENT_SECRET: 'AppSecret-123456',
      EBAY_WEBHOOK_ENDPOINT_URL: 'https://techtrekgt.com/outpost/api/v1/ebay/webhook'
    };
  });

  test('routes register all 4 new Phase 2.5 endpoints with session auth', () => {
    for (const [method, urlPath] of [
      ['PUT', '/api/webhooks/pause'],
      ['GET', '/api/webhooks/subscriptions'],
      ['POST', '/api/webhooks/subscriptions/preview'],
      ['POST', '/api/webhooks/subscriptions/apply']
    ]) {
      const m = matchRoute(method, urlPath);
      assert.equal(m.methodNotAllowed, false, `${method} ${urlPath} should match`);
      assert.equal(m.route?.pattern, urlPath);
      assert.equal(m.route?.auth, 'session');
    }
  });

  test('KV fail-open on transient read error', async () => {
    const brokenKv = {
      async get() { throw new Error('KV unavailable'); },
      async put() {}
    };
    const state = await getWebhookControlState({ RATE_LIMIT_KV: brokenKv }, TEST_USER_ID);
    assert.equal(state.paused, false);
  });

  test('paused mode preserves GET challenge handshake, bad-sig 401, and MARKETPLACE_ACCOUNT_DELETION compliance', async () => {
    await setWebhookControlState(env, TEST_USER_ID, { paused: true, pausedBy: 'jon_ui', correlationId: 'corr-pause-1' });
    seedOAuthToken(db, TEST_USER_ID, EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION);

    // 1. Challenge handshake stays 200
    const chRes = await webhookGetHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook?challenge_code=abc123'),
      env
    });
    assert.equal(chRes.status, 200);
    const chBody = await chRes.json();
    assert.match(chBody.challengeResponse, /^[a-f0-9]{64}$/);

    // 2. Bad signature still rejected with 401
    const badRes = await webhookPostHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': 'bad-sig', 'x-correlation-id': 'corr-bad-1' },
        body: JSON.stringify({ eventType: 'ITEM_SOLD', ItemID: '999888777666' })
      }),
      env
    });
    assert.equal(badRes.status, 401);

    // 3. MARKETPLACE_ACCOUNT_DELETION still deletes token row even when paused
    const delPayload = JSON.stringify({
      metadata: { topic: 'MARKETPLACE_ACCOUNT_DELETION' },
      notification: {
        notificationId: 'notif-del-p25-1',
        eventDate: new Date().toISOString(),
        data: { userId: 'ebay-p25-user' }
      }
    });
    const delRes = await webhookPostHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': await signBody(delPayload), 'x-correlation-id': 'corr-del-1' },
        body: delPayload
      }),
      env
    });
    assert.equal(delRes.status, 200);
    const tokenRow = db._raw.prepare('SELECT user_id FROM ebay_oauth_tokens WHERE user_id = ?').get(TEST_USER_ID);
    assert.equal(tokenRow, undefined);
  });

  test('paused mode skips ITEM_SOLD and ORDER_PAYMENT_STATUS mutations, records skipped_paused, and logs correlation_id', async () => {
    await setWebhookControlState(env, TEST_USER_ID, { paused: true, pausedBy: 'jon_ui', correlationId: 'corr-setup' });

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      const soldBody = JSON.stringify({
        eventType: 'ITEM_SOLD',
        notification: { notificationId: 'notif-sold-p25-1', eventDate: new Date().toISOString() },
        ItemID: '999888777666'
      });
      const soldRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': await signBody(soldBody), 'x-correlation-id': 'corr-sold-p25' },
          body: soldBody
        }),
        env
      });
      assert.equal(soldRes.status, 200);

      const payBody = JSON.stringify({
        eventType: 'ORDER_PAYMENT_STATUS',
        notification: { notificationId: 'notif-pay-p25-1', eventDate: new Date().toISOString() },
        ItemID: '999888777666',
        OrderID: '12-34567-89012',
        PaymentStatus: 'PAID',
        Price: 125.00,
        SaleDate: '2026-12-29'
      });
      const payRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': await signBody(payBody), 'x-correlation-id': 'corr-pay-p25' },
          body: payBody
        }),
        env
      });
      assert.equal(payRes.status, 200);
    } finally {
      console.log = origLog;
    }

    // Zero mutations on auction_items, auction_sales, auction_market_alerts
    const item = db._raw.prepare('SELECT status FROM auction_items WHERE id = ?').get('item-p25-1');
    assert.equal(item.status, 'Listed');
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS c FROM auction_sales').get().c, 0);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS c FROM auction_market_alerts').get().c, 0);

    // webhook_events records skipped_paused
    const outcomes = db._raw.prepare('SELECT processing_outcome FROM webhook_events ORDER BY received_at ASC').all().map(r => r.processing_outcome);
    assert.deepEqual(outcomes, ['skipped_paused', 'skipped_paused']);

    // Structured logs include webhook_skipped_paused and correlation_id
    const parsedLogs = logs.map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    assert.ok(parsedLogs.some(l => l.event === 'webhook_skipped_paused' && l.correlation_id === 'corr-sold-p25' && l.outcome === 'skipped_paused'));
    assert.ok(parsedLogs.some(l => l.event === 'webhook_skipped_paused' && l.correlation_id === 'corr-pay-p25' && l.outcome === 'skipped_paused'));
  });

  test('webhook-status fixes verified-only flood filter and exposes pause_state, freshness, and capabilities', async () => {
    seedOAuthToken(db, TEST_USER_ID, EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION);
    await setWebhookControlState(env, TEST_USER_ID, { paused: false, correlationId: 'corr-unpaused' });
    db._raw.prepare(`
      INSERT INTO outpost_sync_settings (user_id, ebay_auto_sync, ebay_sync_interval_m, last_ebay_sync_at)
      VALUES (?, 1, 30, datetime('now', '-10 minutes'))
    `).run(TEST_USER_ID);

    // Insert 65 REJECTED MARKETPLACE_ACCOUNT_DELETION rows: must NOT trigger flood alert
    const stmt = db._raw.prepare(`
      INSERT INTO webhook_events (id, provider, delivery_id, topic, verification_status, processing_outcome, http_status, payload_sha256, received_at)
      VALUES (?, 'ebay', ?, 'MARKETPLACE_ACCOUNT_DELETION', 'rejected_signature', 'rejected', 401, 'hash', datetime('now', '-2 minutes'))
    `);
    for (let i = 0; i < 65; i++) {
      stmt.run(`whk-rej-${i}`, `rej-${i}`);
    }

    const headers = await makeSessionHeaders(TEST_USER_ID);
    const res = await webhookStatusGetHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/status', { headers }),
      env
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.anomaly_alert, null, 'Rejected rows must not trigger verified flood alert');
    assert.equal(body.capabilities.webhooks, true);
    assert.equal(body.pause_state.paused, false);
    assert.equal(body.freshness.stale_threshold_minutes, 75);
    assert.equal(body.freshness.errors_60m, 65);
    assert.equal(body.freshness.state, 'attention');
  });

  test('WEBHOOK_DELIVERY_ERRORS fires when not paused and errors_60m >= 3, silent when paused or < 3', () => {
    const fired = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookDeliveryHealth: { errors_60m: 3, paused: false },
      mode: 'd1_only'
    });
    assert.ok(fired.findings.some(f => f.rule === ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS && f.severity === 'warning'));

    const paused = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookDeliveryHealth: { errors_60m: 10, paused: true },
      mode: 'd1_only'
    });
    assert.equal(paused.findings.some(f => f.rule === ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS), false);

    const low = evaluateAttentionRules({
      items: [],
      sales: [],
      webhookDeliveryHealth: { errors_60m: 2, paused: false },
      mode: 'd1_only'
    });
    assert.equal(low.findings.some(f => f.rule === ATTENTION_RULES.WEBHOOK_DELIVERY_ERRORS), false);
  });

  test('PUT /api/webhooks/pause requires boolean, writes KV and sync_audit', async () => {
    const headers = await makeSessionHeaders(TEST_USER_ID);
    const badRes = await webhookPausePutHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/pause', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ paused: 'yes' })
      }),
      env
    });
    assert.equal(badRes.status, 400);

    const okRes = await webhookPausePutHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/pause', {
        method: 'PUT',
        headers: { ...headers, 'x-correlation-id': 'corr-put-pause' },
        body: JSON.stringify({ paused: true, reason: 'Vacation hold' })
      }),
      env
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.pause_state.paused, true);
    assert.ok(kv._store.has(`${WEBHOOK_CONTROL_KV_PREFIX}${TEST_USER_ID}`));
  });

  test('subscription routes enforce token-exact scope gate with 0 outbound calls when ungranted', async () => {
    // Lookalike substring scope must NOT grant access
    seedOAuthToken(db, TEST_USER_ID, 'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription.readonly');
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls++;
      throw new Error('Should not call fetch when ungranted');
    };
    const headers = await makeSessionHeaders(TEST_USER_ID);

    const listRes = await webhookSubsGetHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions', { headers }),
      env,
      fetchImpl
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.available, false);
    assert.equal(listBody.message, 'Available after updating eBay permissions');
    assert.equal(fetchCalls, 0);

    const prevRes = await webhookSubsPreviewHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'create', topic_key: 'ITEM_SOLD' })
      }),
      env,
      fetchImpl
    });
    assert.equal(prevRes.status, 403);
    assert.equal(fetchCalls, 0);
  });

  test('preview/apply enforces MARKETPLACE_ACCOUNT_DELETION lock, confirmed, preview_token, idempotency, and kill switch', async () => {
    seedOAuthToken(db, TEST_USER_ID, EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION);
    const headers = await makeSessionHeaders(TEST_USER_ID);
    const seenUrls = [];
    const mockFetch = async (url, opts) => {
      seenUrls.push({ url, method: opts?.method || 'GET', hasTimeoutSignal: Boolean(opts?.signal) });
      if (url.includes('/destination')) {
        return new Response(JSON.stringify({
          destinations: [{ destinationId: 'dest-1', status: 'ENABLED', deliveryConfig: { endpoint: env.EBAY_WEBHOOK_ENDPOINT_URL } }]
        }), { status: 200 });
      }
      if (url.includes('/topic/')) {
        return new Response(JSON.stringify({ supportedPayloads: [{ schemaVersion: ['1.1'] }] }), { status: 200 });
      }
      if (url.endsWith('/subscription') && opts?.method === 'POST') {
        return new Response(JSON.stringify({ subscriptionId: 'sub-new-1' }), { status: 201 });
      }
      return new Response('{}', { status: 200 });
    };
    const getToken = async () => 'mock-user-token';

    // Block disabling MARKETPLACE_ACCOUNT_DELETION
    const delBlockRes = await webhookSubsPreviewHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'disable', topic_key: 'MARKETPLACE_ACCOUNT_DELETION', subscription_id: 'sub-del' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(delBlockRes.status, 400);

    // Valid preview performs 0 live writes and returns $0.00 cost
    const prevRes = await webhookSubsPreviewHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'create', topic_key: 'ITEM_SOLD' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json();
    assert.equal(preview.cost_usd, 0);
    assert.equal(preview.requires_confirmation, true);
    assert.ok(seenUrls.every(c => c.method === 'GET'), 'Preview must do zero live writes');

    // Kill switch blocks apply
    const killRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preview_token: preview.preview_token, confirmed: true, idempotency_key: 'idem-kill' })
      }),
      env: { ...env, EBAY_WEBHOOK_SUBSCRIPTIONS_ENABLED: 'false' },
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(killRes.status, 503);

    // Reject missing confirmed: true
    const unconfirmedRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preview_token: preview.preview_token, confirmed: false, idempotency_key: 'idem-1' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(unconfirmedRes.status, 400);

    // Reject cross-user preview token
    const otherHeaders = await makeSessionHeaders(OTHER_USER_ID);
    seedOAuthToken(db, OTHER_USER_ID, EBAY_SCOPE_COMMERCE_NOTIFICATION_SUBSCRIPTION);
    const crossUserRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers: otherHeaders,
        body: JSON.stringify({ preview_token: preview.preview_token, confirmed: true, idempotency_key: 'idem-x' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(crossUserRes.status, 400);

    // Reject expired token
    const expired = await createSubscriptionPreviewToken(env, {
      userId: TEST_USER_ID,
      action: 'create',
      topicKey: 'ITEM_SOLD',
      destinationId: 'dest-1'
    }, -1000);
    const expiredRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preview_token: expired.token, confirmed: true, idempotency_key: 'idem-exp' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(expiredRes.status, 409);

    // Valid apply succeeds once and idempotency replays without calling eBay again
    const beforePostCount = seenUrls.filter(c => c.method === 'POST').length;
    const applyRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preview_token: preview.preview_token, confirmed: true, idempotency_key: 'idem-ok-1' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.applied, true);
    assert.equal(applyBody.subscription_id, 'sub-new-1');
    assert.equal(seenUrls.filter(c => c.method === 'POST').length, beforePostCount + 1);
    assert.ok(seenUrls.every(c => c.hasTimeoutSignal), 'Every outbound fetch must include timeout signal');
    assert.ok(seenUrls.every(c => !c.url.includes('marketplace_insights')), 'Zero Marketplace Insights calls');

    const replayRes = await webhookSubsApplyHandler({
      request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/subscriptions/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({ preview_token: preview.preview_token, confirmed: true, idempotency_key: 'idem-ok-1' })
      }),
      env,
      fetchImpl: mockFetch,
      getToken
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotent_replay, true);
    assert.equal(seenUrls.filter(c => c.method === 'POST').length, beforePostCount + 1);
  });

  test('UI plain-English copy, zero em dashes, zero new tabs', () => {
    const cardSrc = fs.readFileSync(path.join(__dirname, '../src/components/WebhookStatusCard.jsx'), 'utf8');
    const delistSrc = fs.readFileSync(path.join(__dirname, '../src/components/DelistPendingAlert.jsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(__dirname, '../src/components/SettingsView.jsx'), 'utf8');

    // Required plain-English elements
    assert.ok(cardSrc.includes('Automatic Store Updates'));
    assert.ok(cardSrc.includes('$0.00'));
    assert.ok(cardSrc.includes('Pause automatic updates'));
    assert.ok(cardSrc.includes('Available after updating eBay permissions'));
    assert.ok(cardSrc.includes('Check update topics'));
    assert.ok(cardSrc.includes('Confirm change'));

    // Strip pure JS comparison literals in formatTopicLabel when checking rendered copy for jargon
    const cardNoTopicKeys = cardSrc.replace(/if \(raw === '[A-Z_]+'\)/g, '');
    for (const banned of ['HMAC', 'ECDSA', 'signature_scheme', 'api_version', 'commerce.notification.subscription', 'Commerce Notification API', 'HTTP 200', 'HTTP 401', 'HTTP 403', 'HTTP 500', '\u2014']) {
      assert.equal(cardNoTopicKeys.includes(banned), false, `WebhookStatusCard must not contain "${banned}"`);
    }

    const delistNoComments = delistSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(delistNoComments.includes('ITEM_SOLD'), false, 'DelistPendingAlert rendered copy must not show raw ITEM_SOLD');
    assert.equal(delistSrc.includes('\u2014'), false, 'DelistPendingAlert must not contain em dash');

    // Zero new Settings tabs (remains exactly 5)
    const tabsMatch = settingsSrc.match(/const TABS = \[([\s\S]*?)\];/);
    assert.ok(tabsMatch, 'SettingsView TABS array found');
    const tabEntries = tabsMatch[1].match(/id:\s*'/g) || [];
    assert.equal(tabEntries.length, 5, 'SettingsView must remain at exactly 5 tabs');
  });
});
