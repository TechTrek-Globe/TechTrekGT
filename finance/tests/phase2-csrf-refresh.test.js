import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as meGet } from '../functions/api/auth/me.js';
import { hashPassword, issueSession, createToken, ACCESS_TOKEN_TTL } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const schemaSql = fs.readFileSync(path.join(__dirname, '../finance-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'super-secret-jwt-key-32-bytes-long-for-testing';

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

describe('Phase 2 Stage 10: CSRF & Session Cookie Refresh Hardening', () => {
  let mockDb;
  let env;

  beforeEach(() => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      RESEND_API_KEY: 're_mock_test_key',
      MAIL_FROM: 'noreply@techtrekgt.com'
    };
  });

  // T1: Two sequential /me calls within the same short window do NOT produce two different csrf_token Set-Cookie values
  test('T1: two sequential /me calls within normal session window do not rotate CSRF or emit Set-Cookie', async () => {
    const pwHash = await hashPassword('ValidPass123!');
    const userId = 'usr-csrf-t1';
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, 'csrft1@example.com', pwHash, 'CSRF Test 1', 'user', 0, 'Active', new Date().toISOString()).run();

    const user = { id: userId, email: 'csrft1@example.com', name: 'CSRF Test 1', role: 'user', token_version: 0 };
    const { token, csrf: initialCsrf } = await issueSession(env, user, { rememberMe: false });

    const makeRequest = () => new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}; csrf_token=${initialCsrf}` }
    });

    // Call 1
    const res1 = await meGet({ request: makeRequest(), env, ctx: {} });
    assert.strictEqual(res1.status, 200);
    const setCookie1 = res1.headers.get('Set-Cookie');
    assert.strictEqual(setCookie1, null, 'Call 1 within valid window must not emit Set-Cookie');

    const body1 = await res1.json();
    assert.strictEqual(body1.success, true);
    assert.strictEqual(body1.csrfToken, initialCsrf, 'Call 1 must echo the existing CSRF token');
    assert.strictEqual(body1.user.id, userId);

    // Call 2 (sequential)
    const res2 = await meGet({ request: makeRequest(), env, ctx: {} });
    assert.strictEqual(res2.status, 200);
    const setCookie2 = res2.headers.get('Set-Cookie');
    assert.strictEqual(setCookie2, null, 'Call 2 within valid window must not emit Set-Cookie');

    const body2 = await res2.json();
    assert.strictEqual(body2.success, true);
    assert.strictEqual(body2.csrfToken, initialCsrf, 'Call 2 must echo the exact same existing CSRF token');
    assert.strictEqual(body1.csrfToken, body2.csrfToken, 'Sequential calls must return identical csrfToken');
  });

  // T2: Session and CSRF cookies are refreshed when expiry approaches (< 25% of ACCESS_TOKEN_TTL remaining)
  test('T2: session and CSRF cookies are refreshed when token expiry approaches', async () => {
    const pwHash = await hashPassword('ValidPass123!');
    const userId = 'usr-csrf-t2';
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, 'csrft2@example.com', pwHash, 'CSRF Test 2', 'user', 0, 'Active', new Date().toISOString()).run();

    const now = Math.floor(Date.now() / 1000);
    // Mint token with 10 minutes remaining (600s < 1800s threshold)
    const expiringSoonSec = 600;
    const { token: expiringToken } = await createToken(
      {
        userId,
        email: 'csrft2@example.com',
        name: 'CSRF Test 2',
        role: 'user',
        tv: 0,
        sid: 'test-sid'
      },
      env.JWT_SECRET,
      expiringSoonSec,
      now + expiringSoonSec
    );

    const oldCsrf = 'old-csrf-token-that-is-still-valid-string-12345';
    const req = new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${expiringToken}; csrf_token=${oldCsrf}` }
    });

    const res = await meGet({ request: req, env, ctx: {} });
    assert.strictEqual(res.status, 200);

    // Refresh branch MUST emit Set-Cookie headers
    const setCookie = res.headers.get('Set-Cookie');
    assert.ok(setCookie, 'Expiring session must emit Set-Cookie headers');
    assert.ok(setCookie.includes('auth_token='), 'Set-Cookie must contain refreshed auth_token');
    assert.ok(setCookie.includes('csrf_token='), 'Set-Cookie must contain refreshed csrf_token');

    const body = await res.json();
    assert.strictEqual(body.success, true);
    assert.ok(body.csrfToken, 'Response must include csrfToken');
    assert.notStrictEqual(body.csrfToken, oldCsrf, 'Refreshed response must issue a brand new csrfToken');
  });

  // T3: Session is refreshed when user session-relevant fields (e.g. role) change in the database
  test('T3: session is refreshed when user role differs from token payload', async () => {
    const pwHash = await hashPassword('ValidPass123!');
    const userId = 'usr-csrf-t3';
    // User role promoted to admin in DB
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, 'csrft3@example.com', pwHash, 'CSRF Test 3', 'admin', 0, 'Active', new Date().toISOString()).run();

    // Token has role: 'user'
    const now = Math.floor(Date.now() / 1000);
    const { token } = await createToken(
      {
        userId,
        email: 'csrft3@example.com',
        name: 'CSRF Test 3',
        role: 'user',
        tv: 0,
        sid: 'test-sid-3'
      },
      env.JWT_SECRET,
      ACCESS_TOKEN_TTL,
      now + ACCESS_TOKEN_TTL
    );

    const oldCsrf = 'existing-csrf-token-value-abcde-12345';
    const req = new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}; csrf_token=${oldCsrf}` }
    });

    const res = await meGet({ request: req, env, ctx: {} });
    assert.strictEqual(res.status, 200);

    const setCookie = res.headers.get('Set-Cookie');
    assert.ok(setCookie, 'Role mismatch must trigger session refresh and Set-Cookie');
    assert.ok(setCookie.includes('auth_token='), 'Must set new auth_token');

    const body = await res.json();
    assert.strictEqual(body.user.isAdmin, true, 'User payload must reflect new admin status');
  });

  // T4: Recovers from partial cookie loss when CSRF cookie is missing
  test('T4: recovers from partial cookie loss when csrf_token cookie is absent', async () => {
    const pwHash = await hashPassword('ValidPass123!');
    const userId = 'usr-csrf-t4';
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, 'csrft4@example.com', pwHash, 'CSRF Test 4', 'user', 0, 'Active', new Date().toISOString()).run();

    const user = { id: userId, email: 'csrft4@example.com', name: 'CSRF Test 4', role: 'user', token_version: 0 };
    const { token } = await issueSession(env, user, { rememberMe: false });

    // Request with ONLY auth_token cookie, missing csrf_token
    const req = new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}` }
    });

    const res = await meGet({ request: req, env, ctx: {} });
    assert.strictEqual(res.status, 200);

    const setCookie = res.headers.get('Set-Cookie');
    assert.ok(setCookie, 'Missing CSRF cookie must trigger session refresh and Set-Cookie');
    assert.ok(setCookie.includes('csrf_token='), 'Must set fresh csrf_token cookie');

    const body = await res.json();
    assert.ok(body.csrfToken, 'Response body must contain newly minted csrfToken');
  });

  // T5: Response payload shape is identical between cached and refreshed branches
  test('T5: response payload shape remains consistent across both branches', async () => {
    const pwHash = await hashPassword('ValidPass123!');
    const userId = 'usr-csrf-t5';
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, 'csrft5@example.com', pwHash, 'CSRF Test 5', 'user', 0, 'Active', new Date().toISOString()).run();

    const user = { id: userId, email: 'csrft5@example.com', name: 'CSRF Test 5', role: 'user', token_version: 0 };
    const { token, csrf } = await issueSession(env, user, { rememberMe: false });

    // Cached branch
    const reqCached = new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}; csrf_token=${csrf}` }
    });
    const resCached = await meGet({ request: reqCached, env, ctx: {} });
    const bodyCached = await resCached.json();

    // Refreshed branch (missing csrf cookie)
    const reqRefreshed = new Request('http://localhost/api/auth/me', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}` }
    });
    const resRefreshed = await meGet({ request: reqRefreshed, env, ctx: {} });
    const bodyRefreshed = await resRefreshed.json();

    const expectedKeys = ['success', 'user', 'householdId', 'csrfToken'];
    assert.deepStrictEqual(Object.keys(bodyCached).sort(), expectedKeys.sort());
    assert.deepStrictEqual(Object.keys(bodyRefreshed).sort(), expectedKeys.sort());

    const expectedUserKeys = [
      'id', 'email', 'name', 'isAdmin', 'emailVerified',
      'pendingEmail', 'securityQuestion', 'hasSecurityQuestion'
    ];
    assert.deepStrictEqual(Object.keys(bodyCached.user).sort(), expectedUserKeys.sort());
    assert.deepStrictEqual(Object.keys(bodyRefreshed.user).sort(), expectedUserKeys.sort());
  });
});
