import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { onRequestPost as loginPost } from '../functions/api/auth/login.js';
import { onRequestPost as registerPost } from '../functions/api/auth/register.js';
import { onRequestGet as rememberedUserGet } from '../functions/api/auth/remembered-user.js';
import { onRequestPost as forgetDevicePost } from '../functions/api/auth/forget-device.js';
import { onRequestPost as logoutPost } from '../functions/api/auth/logout.js';
import {
  hashPassword,
  createToken,
  verifyToken,
  createTrustedDeviceToken,
  verifyTrustedDeviceToken,
  TRUSTED_DEVICE_COOKIE,
  TRUSTED_DEVICE_TTL,
  ERROR_CODES
} from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const schemaSql = fs.readFileSync(path.join(__dirname, '../finance-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'super-secret-jwt-key-32-bytes-long-for-testing';
const TEST_CODE_HMAC_SECRET = 'test-code-hmac-secret-32-bytes-long';
const TEST_TURNSTILE_SECRET = '0x4AAAAAAAJX-test-secret-key';
const TEST_MUSE_KEY = 'muse-test-api-key-1234567890';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return {
    _raw: db,
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) { boundParams = params; return this; },
        async first() { return db.prepare(sql).get(...boundParams) || null; },
        async all() { return { results: db.prepare(sql).all(...boundParams) }; },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    },
    async batch(statements) {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    }
  };
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const combined = res.headers.get('Set-Cookie');
  return combined ? [combined] : [];
}

function extractCookieValue(setCookies, name) {
  for (const c of setCookies) {
    const match = c.match(new RegExp(`^${name}=([^;]+)`));
    if (match && match[1]) return match[1];
  }
  return null;
}

describe('Trusted-device cookie & returning-user backend (Tranche 1)', () => {
  let mockDb;
  let env;
  const originalFetch = globalThis.fetch;
  let siteverifyCalls = 0;

  beforeEach(() => {
    mockDb = createMockD1();
    siteverifyCalls = 0;
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      CODE_HMAC_SECRET: TEST_CODE_HMAC_SECRET,
      TURNSTILE_SECRET_KEY: TEST_TURNSTILE_SECRET,
      MUSE_API_KEY: TEST_MUSE_KEY,
      MUSE_OWNER_USER_ID: 'usr-td-1'
    };

    globalThis.fetch = async (url) => {
      if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
        siteverifyCalls += 1;
        return new Response(JSON.stringify({ success: true, action: 'login', hostname: 'localhost' }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return originalFetch(url);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  test('1. token signing, verification, and strict isolation from session JWT', async () => {
    const user = { id: 'usr-td-1', email: 'Alice@Example.com', name: 'Alice Smith' };
    const { token, payload } = await createTrustedDeviceToken(user, TEST_JWT_SECRET, TRUSTED_DEVICE_TTL);
    assert.ok(token.split('.').length === 3);
    assert.strictEqual(payload.purpose, 'trusted_device');
    assert.strictEqual(payload.email, 'alice@example.com');

    // Valid token verifies
    const verified = await verifyTrustedDeviceToken(token, TEST_JWT_SECRET);
    assert.ok(verified);
    assert.strictEqual(verified.sub, 'usr-td-1');
    assert.strictEqual(verified.email, 'alice@example.com');

    // Session verifyToken MUST strictly reject trusted-device token
    const asSession = await verifyToken(token, TEST_JWT_SECRET);
    assert.strictEqual(asSession, null, 'verifyToken must reject tt_trusted_device token');

    // Regular session JWT MUST be rejected by verifyTrustedDeviceToken
    const { token: sessionJwt } = await createToken(
      { userId: 'usr-td-1', email: 'alice@example.com', name: 'Alice Smith', role: 'user', tv: 0 },
      TEST_JWT_SECRET
    );
    const asTd = await verifyTrustedDeviceToken(sessionJwt, TEST_JWT_SECRET);
    assert.strictEqual(asTd, null, 'verifyTrustedDeviceToken must reject session JWT');

    // Tampered token rejected (flip a non-padding character in the signature)
    const parts = token.split('.');
    const sigFirst = parts[2][0] === 'A' ? 'B' : 'A';
    const tampered = `${parts[0]}.${parts[1]}.${sigFirst}${parts[2].slice(1)}`;
    assert.strictEqual(await verifyTrustedDeviceToken(tampered, TEST_JWT_SECRET), null);

    // Expired token rejected
    const { token: expired } = await createTrustedDeviceToken(user, TEST_JWT_SECRET, -10);
    assert.strictEqual(await verifyTrustedDeviceToken(expired, TEST_JWT_SECRET), null);
  });

  test('2. GET /api/auth/remembered-user validates cookie and fails closed with Max-Age=0', async () => {
    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind('usr-td-1', 'alice@example.com', pwHash, 'Alice Smith', 'user', 0, 'Active', 1).run();

    const { token: validTd } = await createTrustedDeviceToken(
      { id: 'usr-td-1', email: 'alice@example.com', name: 'Alice Smith' },
      TEST_JWT_SECRET
    );

    const okRes = await rememberedUserGet({
      request: new Request('https://localhost/api/auth/remembered-user', {
        headers: { Cookie: `${TRUSTED_DEVICE_COOKIE}=${validTd}` }
      }),
      env,
      requestId: 'req-rem-ok'
    });
    assert.strictEqual(okRes.status, 200);
    const okData = await okRes.json();
    assert.strictEqual(okData.remembered, true);
    assert.strictEqual(okData.displayName, 'Alice Smith');
    assert.strictEqual(okData.maskedEmail, 'a***@example.com');
    assert.strictEqual(okData.id, undefined);
    assert.strictEqual(okData.email, undefined);

    // Invalid cookie returns remembered:false and clears all paths
    const badRes = await rememberedUserGet({
      request: new Request('https://localhost/api/auth/remembered-user', {
        headers: { Cookie: `${TRUSTED_DEVICE_COOKIE}=not-a-valid-token` }
      }),
      env,
      requestId: 'req-rem-bad'
    });
    assert.strictEqual(badRes.status, 200);
    assert.deepStrictEqual(await badRes.json(), { remembered: false });
    const badCookies = getSetCookies(badRes);
    assert.ok(badCookies.some((c) => c.startsWith(`${TRUSTED_DEVICE_COOKIE}=;`) && c.includes('Max-Age=0') && c.includes('Path=/api/auth')));
    assert.ok(badCookies.some((c) => c.startsWith(`${TRUSTED_DEVICE_COOKIE}=;`) && c.includes('Max-Age=0') && c.includes('Path=/finance/api/auth')));

    // Suspended account clears cookie
    await mockDb.prepare('UPDATE users SET status = ? WHERE id = ?').bind('Suspended', 'usr-td-1').run();
    const suspRes = await rememberedUserGet({
      request: new Request('https://localhost/api/auth/remembered-user', {
        headers: { Cookie: `${TRUSTED_DEVICE_COOKIE}=${validTd}` }
      }),
      env,
      requestId: 'req-rem-susp'
    });
    assert.deepStrictEqual(await suspRes.json(), { remembered: false });
    assert.ok(getSetCookies(suspRes).some((c) => c.includes('Max-Age=0')));

    // MUSE API key rejected via worker.fetch (cookie-only /api/auth/* invariant)
    const museRes = await worker.fetch(
      new Request('https://techtrekgt.com/api/auth/remembered-user', {
        method: 'GET',
        headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
      }),
      env
    );
    assert.strictEqual(museRes.status, 403);
  });

  test('3. POST /api/auth/forget-device clears cookie and rejects MUSE API key', async () => {
    const res = await forgetDevicePost({
      request: new Request('https://localhost/api/auth/forget-device', { method: 'POST' }),
      env,
      requestId: 'req-forget-1'
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { success: true });
    const cookies = getSetCookies(res);
    assert.ok(cookies.some((c) => c.includes(`${TRUSTED_DEVICE_COOKIE}=;`) && c.includes('Path=/api/auth') && c.includes('Max-Age=0')));
    assert.ok(cookies.some((c) => c.includes(`${TRUSTED_DEVICE_COOKIE}=;`) && c.includes('Path=/finance/api/auth') && c.includes('Max-Age=0')));

    const museRes = await worker.fetch(
      new Request('https://techtrekgt.com/api/auth/forget-device', {
        method: 'POST',
        headers: { 'X-Muse-Api-Key': TEST_MUSE_KEY }
      }),
      env
    );
    assert.strictEqual(museRes.status, 403);
  });

  test('4. POST /api/auth/login issues cookie, skips Turnstile when valid, fails closed on wrong password, and keeps register Turnstile enforced', async () => {
    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind('usr-td-1', 'alice@example.com', pwHash, 'Alice Smith', 'user', 0, 'Active', 1).run();

    // First login with rememberMe:true + Turnstile issues tt_trusted_device
    const firstRes = await loginPost({
      request: new Request('https://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'alice@example.com',
          password: 'Password123!',
          rememberMe: true,
          turnstileToken: 'valid-ts-token'
        })
      }),
      env,
      requestId: 'req-login-1'
    });
    assert.strictEqual(firstRes.status, 200);
    assert.strictEqual(siteverifyCalls, 1, 'Initial login must call Turnstile siteverify');
    const firstCookies = getSetCookies(firstRes);
    const tdToken = extractCookieValue(firstCookies, TRUSTED_DEVICE_COOKIE);
    assert.ok(tdToken, 'tt_trusted_device cookie must be issued when rememberMe=true');
    assert.ok(firstCookies.some((c) => c.includes(`${TRUSTED_DEVICE_COOKIE}=`) && c.includes('HttpOnly') && c.includes('Secure') && c.includes('SameSite=Strict') && c.includes('Max-Age=2592000')));

    // Voluntary logout clears auth_token/csrf_token but does NOT clear tt_trusted_device
    const logoutRes = await logoutPost({
      request: new Request('https://localhost/api/auth/logout', { method: 'POST' }),
      env
    });
    assert.strictEqual(logoutRes.status, 200);
    const logoutCookies = getSetCookies(logoutRes);
    assert.ok(!logoutCookies.some((c) => c.startsWith(`${TRUSTED_DEVICE_COOKIE}=`)), 'logout must preserve tt_trusted_device');

    // Returning password-only login skips Turnstile
    siteverifyCalls = 0;
    const returningRes = await loginPost({
      request: new Request('https://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${TRUSTED_DEVICE_COOKIE}=${tdToken}`
        },
        body: JSON.stringify({
          password: 'Password123!',
          useTrustedDevice: true
        })
      }),
      env,
      requestId: 'req-login-td'
    });
    assert.strictEqual(returningRes.status, 200);
    assert.strictEqual(siteverifyCalls, 0, 'Trusted-device login must skip Turnstile siteverify');

    // Wrong password immediately fails closed and clears tt_trusted_device
    const wrongRes = await loginPost({
      request: new Request('https://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${TRUSTED_DEVICE_COOKIE}=${tdToken}`
        },
        body: JSON.stringify({
          password: 'WrongPassword!',
          useTrustedDevice: true
        })
      }),
      env,
      requestId: 'req-login-wrong'
    });
    assert.strictEqual(wrongRes.status, 401);
    const wrongBody = await wrongRes.json();
    assert.strictEqual(wrongBody.code, ERROR_CODES.INVALID_CREDENTIALS);
    assert.strictEqual(wrongBody.trustedDeviceCleared, true);
    assert.strictEqual(wrongBody.requireTurnstile, true);
    assert.ok(getSetCookies(wrongRes).some((c) => c.startsWith(`${TRUSTED_DEVICE_COOKIE}=;`) && c.includes('Max-Age=0')));

    // Register MUST still enforce Turnstile even when tt_trusted_device cookie is sent
    const regRes = await registerPost({
      request: new Request('https://localhost/api/auth/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${TRUSTED_DEVICE_COOKIE}=${tdToken}`
        },
        body: JSON.stringify({
          name: 'Bob New',
          email: 'bob@example.com',
          password: 'Password123!',
          securityQuestion: 'First pet?',
          securityAnswer: 'Rex'
        })
      }),
      env,
      requestId: 'req-reg-ts'
    });
    assert.strictEqual(regRes.status, 400, 'Register must never skip Turnstile');
  });
});
