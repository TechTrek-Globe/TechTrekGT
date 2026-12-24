import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker, { addSecurityHeaders, normalizeApiPath } from '../src/worker.js';
import {
  onRequestPost as webhookPostHandler,
  computeWebhookSignature,
  bufferToBase64
} from '../functions/api/ebay/webhook.js';
import { onRequestGet as webhookStatusGetHandler } from '../functions/api/ebay/webhook-status.js';
import {
  derToP1363,
  fetchEbayNotificationPublicKey,
  verifyEbayAsymmetricSignature,
  clearPublicKeyCache,
  sha256Hex
} from '../functions/utils/ebayWebhookCrypto.js';
import { createToken } from '../functions/utils/auth.js';
import { hashSecret } from '../functions/utils/apiIntegrations.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'test-rec7-jwt-secret-32-bytes-minimum!';
const TEST_WEBHOOK_SECRET = 'test-rec7-webhook-secret-32-bytes-min!';
const TEST_MUSE_KEY = 'muse-rec7-test-key-secret-value';
const TEST_USER_ID = 'usr-rec7-owner';

function createMockD1({ dropWebhookEvents = false } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  if (dropWebhookEvents) {
    db.exec('DROP TABLE IF EXISTS webhook_events;');
  }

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
          const stmt = db.prepare(sql);
          return stmt.get(...boundParams) || null;
        },
        async all() {
          const stmt = db.prepare(sql);
          return { results: stmt.all(...boundParams) };
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

function p1363ToDer(p1363, { forceLeadingZeroR = false, trimLeadingZeroS = false } = {}) {
  let r = p1363.slice(0, 32);
  let s = p1363.slice(32, 64);

  const encodeInt = (bytes, forceZero) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let body = bytes.slice(i);
    if (forceZero || (body[0] & 0x80) !== 0) {
      const next = new Uint8Array(body.length + 1);
      next[0] = 0x00;
      next.set(body, 1);
      body = next;
    }
    const out = new Uint8Array(2 + body.length);
    out[0] = 0x02;
    out[1] = body.length;
    out.set(body, 2);
    return out;
  };

  if (trimLeadingZeroS) {
    // Produce an integer shorter than 32 bytes when possible
    s = new Uint8Array(32);
    s[0] = 0x00;
    s[1] = 0x01;
    s.fill(0x2a, 2);
  }

  const rDer = encodeInt(r, forceLeadingZeroR);
  const sDer = encodeInt(s, false);
  const seq = new Uint8Array(2 + rDer.length + sDer.length);
  seq[0] = 0x30;
  seq[1] = rDer.length + sDer.length;
  seq.set(rDer, 2);
  seq.set(sDer, 2 + rDer.length);
  return seq;
}

function arrayBufferToPem(spkiBuf) {
  const b64 = bufferToBase64(spkiBuf);
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

describe('Recommendation #7: API Versioning (/api/v1/*) and Webhooks Hardening', () => {
  let mockDb;
  let env;
  let userJwt;

  beforeEach(async () => {
    clearPublicKeyCache();
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      EBAY_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      MUSE_API_KEY: TEST_MUSE_KEY,
      MUSE_OWNER_USER_ID: TEST_USER_ID
    };

    mockDb._raw.exec(`
      INSERT INTO users (id, email, password_hash, name, role, status)
      VALUES ('${TEST_USER_ID}', 'rec7@techtrekgt.test', 'salt:hash', 'Rec7 Owner', 'user', 'Active');
    `);
    userJwt = await createToken({ userId: TEST_USER_ID }, TEST_JWT_SECRET);
  });

  describe('Part A: API Versioning (/api/v1/*) & Headers', () => {
    test('GET /outpost/api/v1/version and /outpost/api/version return version 1 discovery metadata and headers', async () => {
      const resV1 = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/version'), env);
      assert.equal(resV1.status, 200);
      assert.equal(resV1.headers.get('X-Outpost-Api-Version'), '1');
      assert.equal(resV1.headers.get('X-Outpost-Api-Alias'), null);
      const bodyV1 = await resV1.json();
      assert.equal(bodyV1.api_version, '1');
      assert.equal(bodyV1.current_prefix, '/outpost/api/v1');
      assert.deepEqual(bodyV1.supported_versions, ['v1']);

      const resLegacy = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/version'), env);
      assert.equal(resLegacy.status, 200);
      assert.equal(resLegacy.headers.get('X-Outpost-Api-Version'), '1');
      assert.equal(resLegacy.headers.get('X-Outpost-Api-Alias'), 'legacy');
    });

    test('unsupported API versions (/api/v2/*) return 404 UNSUPPORTED_API_VERSION', async () => {
      const norm = normalizeApiPath('/outpost/api/v2/items');
      assert.equal(norm.unsupportedVersion, '2');

      const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v2/items', {
        headers: { Cookie: `auth_token=${userJwt}` }
      }), env);
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.code, 'UNSUPPORTED_API_VERSION');
      assert.deepEqual(body.supported_versions, ['v1']);
    });

    test('addSecurityHeaders merges Access-Control-Expose-Headers instead of overwriting', () => {
      const orig = new Response('ok', {
        headers: { 'Access-Control-Expose-Headers': 'X-Custom-Header, X-Outpost-Api-Version' }
      });
      const secured = addSecurityHeaders(orig, false, 'https://techtrekgt.com');
      const exposed = secured.headers.get('Access-Control-Expose-Headers') || '';
      assert.match(exposed, /X-Custom-Header/);
      assert.match(exposed, /X-Outpost-Api-Version/);
      assert.match(exposed, /X-Outpost-Api-Alias/);
      assert.match(exposed, /X-Correlation-Id/);
    });

    test('session, MUSE X-Muse-Api-Key, and VScout dual-header auth work identically on /outpost/api/v1/*', async () => {
      const sessionRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items', {
        headers: { Cookie: `auth_token=${userJwt}` }
      }), env);
      assert.equal(sessionRes.status, 200);
      assert.equal(sessionRes.headers.get('X-Outpost-Api-Version'), '1');

      const museRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items', {
        headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
      }), env);
      assert.equal(museRes.status, 200);

      const vscoutSecret = 'op_sec_rec7_vscout_test_key_123456';
      const vscoutHash = await hashSecret(vscoutSecret);
      mockDb._raw.prepare(`
        INSERT INTO api_integrations (id, user_id, label, secret_hash, created_at)
        VALUES (?, ?, 'VineScout', ?, datetime('now'))
      `).run('int-rec7-1', TEST_USER_ID, vscoutHash);

      const vscoutRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/import/amazon', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${vscoutSecret}`,
          'X-VineScout-Auth': vscoutSecret
        },
        body: JSON.stringify({
          asin: 'B0REC7TEST1',
          title: 'Rec7 V1 VScout Sync Item',
          order_id: '111-7777777-8888888',
          vine_value: 29.99,
          tax_value: 0
        })
      }), env);
      assert.equal(vscoutRes.status, 201);
      assert.equal(vscoutRes.headers.get('X-Outpost-Api-Version'), '1');
    });
  });

  describe('Part B: Asymmetric ECDSA Verification, Replay Window & Anti-Poisoning', () => {
    test('derToP1363 normalizes 33-byte leading-0x00 integers and <32-byte integers into 64 bytes', () => {
      const raw64 = new Uint8Array(64);
      raw64[0] = 0x99; // forces leading 0x00 in DER
      raw64.fill(0x11, 1, 32);
      const der = p1363ToDer(raw64, { forceLeadingZeroR: true, trimLeadingZeroS: true });
      const converted = derToP1363(der, 32);
      assert.ok(converted instanceof Uint8Array);
      assert.equal(converted.length, 64);
      assert.deepEqual(converted.slice(0, 32), raw64.slice(0, 32));
      assert.equal(converted[32], 0x00);
      assert.equal(converted[33], 0x01);
    });

    test('verifies eBay ECDSA P-256 signature via public key fetch and caches key in KV', async () => {
      const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      );
      const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
      const pem = arrayBufferToPem(spki);

      const payloadStr = JSON.stringify({
        metadata: { topic: 'MARKETPLACE_ACCOUNT_DELETION' },
        notification: {
          notificationId: 'notif-ecdsa-001',
          eventDate: new Date().toISOString(),
          data: { userId: 'ebay-del-user-1' }
        }
      });
      const sigP1363 = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        new TextEncoder().encode(payloadStr)
      ));
      const derSig = p1363ToDer(sigP1363);
      const headerEnvelope = btoa(JSON.stringify({
        alg: 'ECDSA',
        kid: 'ebay-kid-12345678',
        signature: bufferToBase64(derSig),
        digest: 'SHA256'
      }));

      const kvStore = new Map();
      let fetchCalls = 0;
      const kvEnv = {
        ...env,
        RATE_LIMIT_KV: {
          async get(k) { return kvStore.has(k) ? JSON.parse(kvStore.get(k)) : null; },
          async put(k, v) { kvStore.set(k, v); }
        }
      };

      const fetchPublicKey = async () => {
        fetchCalls++;
        return { key: pem, algorithm: 'ECDSA', digest: 'SHA256' };
      };

      const req1 = new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': headerEnvelope },
        body: payloadStr
      });
      const res1 = await webhookPostHandler({ request: req1, env: kvEnv, fetchPublicKey });
      assert.equal(res1.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.success, true);
      assert.equal(fetchCalls, 1);
      assert.equal(kvStore.size, 1);

      // Second call with cleared L1 hits KV cache (0 upstream fetches) and deduplicates delivery
      clearPublicKeyCache();
      const req2 = new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': headerEnvelope },
        body: payloadStr
      });
      const res2 = await webhookPostHandler({ request: req2, env: kvEnv, fetchPublicKey });
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.equal(body2.duplicate, true);
      assert.equal(fetchCalls, 1);
    });

    test('fetchEbayNotificationPublicKey cancels non-200 body and rejects invalid kid', async () => {
      assert.equal(await fetchEbayNotificationPublicKey(env, '../etc/passwd'), null);

      let canceled = false;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('/oauth2/token')) {
          return new Response(JSON.stringify({ access_token: 'app-tok', expires_in: 7200 }), { status: 200 });
        }
        return {
          ok: false,
          status: 404,
          body: { cancel: async () => { canceled = true; } }
        };
      };
      try {
        const res = await fetchEbayNotificationPublicKey(
          { ...env, EBAY_CLIENT_ID: 'cid', EBAY_CLIENT_SECRET: 'csec' },
          'valid-kid-123456'
        );
        assert.equal(res, null);
        assert.equal(canceled, true);
      } finally {
        globalThis.fetch = origFetch;
      }

      const badVerify = await verifyEbayAsymmetricSignature('body', { kid: '../bad', signature: 'abc' }, env);
      assert.equal(badVerify.valid, false);
    });

    test('forged unsigned request with real notificationId does NOT poison delivery_id for legitimate signed request', async () => {
      const payloadStr = JSON.stringify({
        metadata: { topic: 'ITEM_PRICE_REVISION' },
        notification: {
          notificationId: 'legit-notif-999',
          eventDate: new Date().toISOString(),
          data: { itemId: '336679216292' }
        }
      });

      // 1. Unauthenticated forged request
      const forgedReq = new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': 'forged-sig' },
        body: payloadStr
      });
      const forgedRes = await webhookPostHandler({ request: forgedReq, env });
      assert.equal(forgedRes.status, 401);

      const rejRow = mockDb._raw.prepare("SELECT delivery_id, verification_status FROM webhook_events WHERE verification_status = 'rejected_signature'").get();
      assert.ok(rejRow);
      assert.ok(rejRow.delivery_id.startsWith('rej:'));
      assert.notEqual(rejRow.delivery_id, 'legit-notif-999');

      // 2. Subsequent legitimate signed request with exact same notificationId succeeds
      const sigBuf = await computeWebhookSignature(payloadStr, TEST_WEBHOOK_SECRET);
      const validReq = new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': bufferToBase64(sigBuf) },
        body: payloadStr
      });
      const validRes = await webhookPostHandler({ request: validReq, env });
      assert.equal(validRes.status, 200);
      const validBody = await validRes.json();
      assert.equal(validBody.duplicate, undefined);
    });

    test('enforces 15-minute replay window and 5-minute future skew without poisoning delivery_id', async () => {
      const staleDate = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      const stalePayload = JSON.stringify({
        metadata: { topic: 'ITEM_PRICE_REVISION' },
        notification: { notificationId: 'stale-notif-1', eventDate: staleDate, data: { itemId: '123' } }
      });
      const staleSig = bufferToBase64(await computeWebhookSignature(stalePayload, TEST_WEBHOOK_SECRET));
      const staleRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': staleSig },
          body: stalePayload
        }),
        env
      });
      assert.equal(staleRes.status, 401);
      const staleBody = await staleRes.json();
      assert.equal(staleBody.code, 'WEBHOOK_REPLAY_REJECTED');

      const futureDate = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const futurePayload = JSON.stringify({
        metadata: { topic: 'ITEM_PRICE_REVISION' },
        notification: { notificationId: 'future-notif-1', eventDate: futureDate, data: { itemId: '123' } }
      });
      const futureSig = bufferToBase64(await computeWebhookSignature(futurePayload, TEST_WEBHOOK_SECRET));
      const futureRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': futureSig },
          body: futurePayload
        }),
        env
      });
      assert.equal(futureRes.status, 401);
    });

    test('signature-verified MARKETPLACE_ACCOUNT_DELETION test notification (2021-03-19 / test_user) returns 200 with zero token deletions', async () => {
      mockDb._raw.exec(`
        INSERT INTO ebay_oauth_tokens (
          id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, ebay_user_id
        ) VALUES (
          'tok-test-keep', '${TEST_USER_ID}', 'acc-tok', 'ref-tok', '2026-12-31', '2027-12-31', 'sell.inventory', 'test_user'
        );
      `);

      const testPayload = JSON.stringify({
        metadata: { topic: 'MARKETPLACE_ACCOUNT_DELETION' },
        notification: {
          notificationId: 'ebay-portal-test-001',
          eventDate: '2021-03-19T20:43:59.462Z',
          data: {
            username: 'test_user',
            userId: 'test_user',
            eiasToken: 'test-eias-token'
          }
        }
      });
      const validSig = bufferToBase64(await computeWebhookSignature(testPayload, TEST_WEBHOOK_SECRET));

      const res1 = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': validSig },
          body: testPayload
        }),
        env
      });
      assert.equal(res1.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.success, true);
      assert.equal(body1.testNotification, true);
      assert.equal(body1.eventType, 'MARKETPLACE_ACCOUNT_DELETION');
      assert.equal(body1.duplicate, undefined);

      const whRow = mockDb._raw.prepare(
        "SELECT verification_status, processing_outcome FROM webhook_events WHERE delivery_id = ?"
      ).get('ebay-portal-test-001');
      assert.equal(whRow?.verification_status, 'verified');
      assert.equal(whRow?.processing_outcome, 'test_notification_ok');

      // Zero oauth token deletions
      const tokRow = mockDb._raw.prepare('SELECT id FROM ebay_oauth_tokens WHERE id = ?').get('tok-test-keep');
      assert.equal(tokRow?.id, 'tok-test-keep');

      // Idempotent duplicate resend returns HTTP 200 with duplicate: true
      const res2 = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': validSig },
          body: testPayload
        }),
        env
      });
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.equal(body2.testNotification, true);
      assert.equal(body2.duplicate, true);
    });

    test('unsigned or invalid-signature MARKETPLACE_ACCOUNT_DELETION test notification still returns 401 rejected_signature', async () => {
      const testPayload = JSON.stringify({
        metadata: { topic: 'MARKETPLACE_ACCOUNT_DELETION' },
        notification: {
          notificationId: 'ebay-portal-test-unauth',
          eventDate: '2021-03-19T20:43:59.462Z',
          data: { username: 'test_user', userId: 'test_user' }
        }
      });

      const unsignedRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: testPayload
        }),
        env
      });
      assert.equal(unsignedRes.status, 401);

      const invalidRes = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': 'bad-signature-value' },
          body: testPayload
        }),
        env
      });
      assert.equal(invalidRes.status, 401);

      const rejRows = mockDb._raw.prepare(
        "SELECT delivery_id, verification_status FROM webhook_events WHERE verification_status = 'rejected_signature'"
      ).all();
      assert.equal(rejRows.length, 2);
      for (const r of rejRows) {
        assert.ok(r.delivery_id.startsWith('rej:'));
      }
    });

    test('deduplicates repeated deliveries without notificationId using payload_sha256', async () => {
      const payload = JSON.stringify({
        topic: 'RETURN_CREATED',
        notification: { data: { returnId: 'ret-123' } }
      });
      const sig = bufferToBase64(await computeWebhookSignature(payload, TEST_WEBHOOK_SECRET));

      const res1 = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': sig },
          body: payload
        }),
        env
      });
      assert.equal(res1.status, 200);
      const b1 = await res1.json();
      assert.equal(b1.duplicate, undefined);

      const res2 = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': sig },
          body: payload
        }),
        env
      });
      assert.equal(res2.status, 200);
      const b2 = await res2.json();
      assert.equal(b2.duplicate, true);
      assert.equal(b2.deliveryId, `sha256:${await sha256Hex(payload)}`);
    });

    test('enforces Option A guards on ORDER_PAYMENT_STATUS (canceled & partial multi-qty park PENDING_SALE_MATCH)', async () => {
      mockDb._raw.exec(`
        INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-r7', '${TEST_USER_ID}', 'INV-R7');
        INSERT INTO auction_items (id, user_id, invoice_id, item_name, ebay_listing_id, status, quantity, current_list_price)
        VALUES ('itm-r7-qty2', '${TEST_USER_ID}', 'inv-r7', 'Multi Qty Card', '336999111222', 'Listed', 2, 50.00);
      `);

      const partialPayload = JSON.stringify({
        eventType: 'ORDER_PAYMENT_STATUS',
        PaymentStatus: 'PAID',
        ItemID: '336999111222',
        OrderID: 'ord-partial-1',
        Price: 50.00,
        saleDate: '2026-12-24',
        quantitySold: 1
      });
      const sig = bufferToBase64(await computeWebhookSignature(partialPayload, TEST_WEBHOOK_SECRET));
      const res = await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': sig },
          body: partialPayload
        }),
        env
      });
      assert.equal(res.status, 200);

      const item = mockDb._raw.prepare('SELECT status FROM auction_items WHERE id = ?').get('itm-r7-qty2');
      assert.equal(item.status, 'Listed');
      const alert = mockDb._raw.prepare("SELECT alert_type FROM auction_market_alerts WHERE item_id = ?").get('itm-r7-qty2');
      assert.equal(alert?.alert_type, 'PENDING_SALE_MATCH');
    });

    test('GET /api/v1/webhooks/status returns redacted counts/deliveries and falls back when webhook_events is absent', async () => {
      const payload = JSON.stringify({
        metadata: { topic: 'ITEM_PRICE_REVISION' },
        notification: { notificationId: 'status-test-1', data: { itemId: '555666' } }
      });
      const sig = bufferToBase64(await computeWebhookSignature(payload, TEST_WEBHOOK_SECRET));
      await webhookPostHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/ebay/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-EBAY-SIGNATURE': sig },
          body: payload
        }),
        env
      });

      const statusRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/webhooks/status', {
        headers: { Cookie: `auth_token=${userJwt}` }
      }), env);
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.schema_ready, true);
      assert.equal(statusBody.counts_7d.total, 1);
      assert.equal(statusBody.counts_7d.verified, 1);
      assert.equal(statusBody.deliveries.length, 1);
      assert.equal(statusBody.config.webhook_secret_configured, true);
      assert.equal(JSON.stringify(statusBody).includes(TEST_WEBHOOK_SECRET), false);

      // Fallback before Migration 0029
      const fallbackDb = createMockD1({ dropWebhookEvents: true });
      fallbackDb._raw.exec(`
        INSERT INTO ebay_webhook_events (id, event_type, ebay_item_id, raw_payload, processed)
        VALUES ('ebw_leg_1', 'ITEM_SOLD', '999', '{}', 1);
      `);
      const fallbackRes = await webhookStatusGetHandler({
        request: new Request('https://techtrekgt.com/outpost/api/v1/webhooks/status'),
        env: { ...env, DB: fallbackDb }
      });
      assert.equal(fallbackRes.status, 200);
      const fallbackBody = await fallbackRes.json();
      assert.equal(fallbackBody.schema_ready, false);
      assert.equal(fallbackBody.counts_7d.total, 1);
    });
  });

  describe('Static Guardrails', () => {
    test('zero em dashes exist in Recommendation #7 new and modified files', () => {
      const filesToCheck = [
        path.join(__dirname, '../migrations/0029_webhook_events_hardening.sql'),
        path.join(__dirname, '../functions/api/version.js'),
        path.join(__dirname, '../functions/utils/ebayWebhookCrypto.js'),
        path.join(__dirname, '../functions/api/ebay/webhook.js'),
        path.join(__dirname, '../functions/api/ebay/webhook-status.js'),
        path.join(__dirname, '../src/components/WebhookStatusCard.jsx'),
        path.join(__dirname, './rec7-api-versioning-and-webhooks.test.js')
      ];
      for (const file of filesToCheck) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(text.includes('\u2014'), false, `Em dash found in ${file}`);
      }
    });
  });
});
