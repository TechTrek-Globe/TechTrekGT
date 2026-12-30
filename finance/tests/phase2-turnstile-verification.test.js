import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestPost as loginPost } from '../functions/api/auth/login.js';
import { onRequestPost as registerPost } from '../functions/api/auth/register.js';
import { onRequestGet as turnstileConfigGet } from '../functions/api/auth/turnstile-config.js';
import { hashPassword, ERROR_CODES } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const schemaSql = fs.readFileSync(path.join(__dirname, '../schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'super-secret-jwt-key-32-bytes-long-for-testing';
const TEST_CODE_HMAC_SECRET = 'test-code-hmac-secret-32-bytes-long';
const TEST_TURNSTILE_SECRET = '0x4AAAAAAAJX-test-secret-key';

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

describe('Phase 2: Cloudflare Turnstile Server-Side Verification Tests', () => {
  let mockDb;
  let env;
  const originalFetch = globalThis.fetch;
  let mockSiteverifyHandler = null;

  beforeEach(() => {
    mockDb = createMockD1();
    env = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      CODE_HMAC_SECRET: TEST_CODE_HMAC_SECRET,
      TURNSTILE_SECRET_KEY: TEST_TURNSTILE_SECRET
    };

    mockSiteverifyHandler = null;
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
        if (mockSiteverifyHandler) {
          return mockSiteverifyHandler(url, options);
        }
        return new Response(JSON.stringify({ success: true }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return originalFetch(url, options);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  test('login is rejected with VALIDATION_ERROR when TURNSTILE_SECRET_KEY is configured and token is missing', async () => {
    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t1', 'turnstile-user@example.com', pwHash, 'Turnstile User', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-user@example.com',
        password: 'Password123!'
        // turnstileToken omitted
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-missing' });
    assert.strictEqual(res.status, 400, 'Must return 400 when Turnstile token is missing');

    const body = await res.json();
    assert.strictEqual(body.code, ERROR_CODES.VALIDATION_ERROR);
    assert.strictEqual(body.error, 'Security verification failed. Please try again.');
  });

  test('login is rejected when Turnstile siteverify returns failure', async () => {
    mockSiteverifyHandler = async (url, options) => {
      return new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t2', 'turnstile-fail@example.com', pwHash, 'Turnstile User', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-fail@example.com',
        password: 'Password123!',
        turnstileToken: 'bad-or-expired-token'
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-fail' });
    assert.strictEqual(res.status, 400);

    const body = await res.json();
    assert.strictEqual(body.code, ERROR_CODES.VALIDATION_ERROR);
    assert.strictEqual(body.error, 'Security verification failed. Please try again.');
  });

  test('login succeeds when Turnstile siteverify returns success', async () => {
    let siteverifyCalled = false;
    mockSiteverifyHandler = async (url, options) => {
      siteverifyCalled = true;
      assert.strictEqual(options.method, 'POST');
      assert.ok(options.body instanceof FormData);
      assert.strictEqual(options.body.get('secret'), TEST_TURNSTILE_SECRET);
      assert.strictEqual(options.body.get('response'), 'valid-turnstile-token');
      return new Response(JSON.stringify({ success: true, action: 'login', hostname: 'localhost', challenge_ts: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t3', 'turnstile-ok@example.com', pwHash, 'Turnstile OK', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-ok@example.com',
        password: 'Password123!',
        turnstileToken: 'valid-turnstile-token'
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-ok' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(siteverifyCalled, true, 'Must call siteverify endpoint');

    const body = await res.json();
    assert.strictEqual(body.success, true);
  });

  test('register is rejected with VALIDATION_ERROR when TURNSTILE_SECRET_KEY is configured and token is missing', async () => {
    const req = new Request('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'New User',
        email: 'new-user-ts@example.com',
        password: 'StrongPassword123!',
        securityQuestion: 'Pet name?',
        securityAnswer: 'Fido'
        // turnstileToken omitted
      })
    });

    const res = await registerPost({ request: req, env, requestId: 'test-reg-ts-missing' });
    assert.strictEqual(res.status, 400);

    const body = await res.json();
    assert.strictEqual(body.code, ERROR_CODES.VALIDATION_ERROR);
    assert.strictEqual(body.error, 'Security verification failed. Please try again.');
  });

  test('register succeeds when Turnstile siteverify returns success', async () => {
    let siteverifyCalled = false;
    mockSiteverifyHandler = async (url, options) => {
      siteverifyCalled = true;
      assert.strictEqual(options.body.get('response'), 'valid-reg-token');
      return new Response(JSON.stringify({ success: true, action: 'register', hostname: 'localhost' }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const req = new Request('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'New Verified User',
        email: 'new-verified@example.com',
        password: 'StrongPassword123!',
        securityQuestion: 'Pet name?',
        securityAnswer: 'Fido',
        turnstileToken: 'valid-reg-token'
      })
    });

    const res = await registerPost({ request: req, env, requestId: 'test-reg-ts-ok' });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(siteverifyCalled, true);
  });

  test('login is rejected when Turnstile action does not match the expected action', async () => {
    mockSiteverifyHandler = async (url, options) => {
      return new Response(JSON.stringify({ success: true, action: 'register', hostname: 'localhost' }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t5', 'turnstile-action-mismatch@example.com', pwHash, 'Turnstile User', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-action-mismatch@example.com',
        password: 'Password123!',
        turnstileToken: 'valid-turnstile-token'
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-action-mismatch' });
    assert.strictEqual(res.status, 400, 'Must return 400 on Turnstile action mismatch');
  });

  test('login is rejected when Turnstile hostname does not match the request host', async () => {
    mockSiteverifyHandler = async (url, options) => {
      return new Response(JSON.stringify({ success: true, action: 'login', hostname: 'evil.example.com' }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t6', 'turnstile-hostname-mismatch@example.com', pwHash, 'Turnstile User', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-hostname-mismatch@example.com',
        password: 'Password123!',
        turnstileToken: 'valid-turnstile-token'
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-hostname-mismatch' });
    assert.strictEqual(res.status, 400, 'Must return 400 on Turnstile hostname mismatch');
  });

  test('login succeeds when Turnstile hostname differs only by case or port', async () => {
    mockSiteverifyHandler = async () => {
      return new Response(JSON.stringify({ success: true, action: 'login', hostname: 'LOCALHOST:443' }), {
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t7', 'turnstile-host-norm@example.com', pwHash, 'Turnstile Norm', 'user', 0).run();

    const req = new Request('https://localhost:8787/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-host-norm@example.com',
        password: 'Password123!',
        turnstileToken: 'valid-turnstile-token'
      })
    });

    const res = await loginPost({ request: req, env, requestId: 'test-ts-host-norm' });
    assert.strictEqual(res.status, 200, 'Normalized hostname match must succeed');
  });

  test('verifyTurnstile logs structured failure reason without leaking secret or token', async () => {
    const logged = [];
    const origWarn = console.warn;
    console.warn = (...args) => logged.push(args.join(' '));
    try {
      mockSiteverifyHandler = async () => {
        return new Response(JSON.stringify({
          success: false,
          'error-codes': ['invalid-input-response']
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      };

      const req = new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'log-check@example.com',
          password: 'Password123!',
          turnstileToken: 'sensitive-raw-turnstile-token-xyz'
        })
      });

      const res = await loginPost({ request: req, env, requestId: 'test-ts-log-codes' });
      assert.strictEqual(res.status, 400);

      const rejectLine = logged.find((line) => line.includes('"type":"turnstile_reject"'));
      assert.ok(rejectLine, 'Expected structured turnstile_reject log');
      const parsed = JSON.parse(rejectLine);
      assert.strictEqual(parsed.requestId, 'test-ts-log-codes');
      assert.strictEqual(parsed.reason, 'siteverify-error-codes');
      assert.deepStrictEqual(parsed.errorCodes, ['invalid-input-response']);
      assert.ok(!rejectLine.includes('sensitive-raw-turnstile-token-xyz'), 'Must never log raw Turnstile token');
      assert.ok(!rejectLine.includes(TEST_TURNSTILE_SECRET), 'Must never log TURNSTILE_SECRET_KEY');
    } finally {
      console.warn = origWarn;
    }
  });

  test('when TURNSTILE_SECRET_KEY is unset, verification is skipped gracefully', async () => {
    const envNoSecret = {
      DB: mockDb,
      JWT_SECRET: TEST_JWT_SECRET,
      CODE_HMAC_SECRET: TEST_CODE_HMAC_SECRET
      // TURNSTILE_SECRET_KEY omitted
    };

    const pwHash = await hashPassword('Password123!');
    await mockDb.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('usr-t4', 'turnstile-skipped@example.com', pwHash, 'Turnstile Skipped', 'user', 0).run();

    const req = new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'turnstile-skipped@example.com',
        password: 'Password123!'
      })
    });

    const res = await loginPost({ request: req, env: envNoSecret, requestId: 'test-ts-skipped' });
    assert.strictEqual(res.status, 200, 'Must allow login when TURNSTILE_SECRET_KEY is not configured');
  });

  test('GET /api/auth/turnstile-config returns disabled when secrets or siteKey are missing', async () => {
    const res = await turnstileConfigGet({ env: { TURNSTILE_SECRET_KEY: 'test-secret' } });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.enabled, false);
    assert.strictEqual(body.siteKey, null);
  });

  test('GET /api/auth/turnstile-config returns enabled and siteKey when configured', async () => {
    const res = await turnstileConfigGet({
      env: {
        TURNSTILE_SECRET_KEY: 'test-secret',
        TURNSTILE_SITE_KEY: '0x4AAAAAAA-test-sitekey'
      }
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.enabled, true);
    assert.strictEqual(body.siteKey, '0x4AAAAAAA-test-sitekey');
  });
});

describe('TurnstileWidget lifecycle stability (reset-loop regression)', () => {
  test('TurnstileWidget stores callbacks in refs and effect depends only on siteKey and action', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/components/TurnstileWidget.jsx'), 'utf8');
    assert.match(src, /onVerifyRef\s*=\s*useRef\(onVerify\)/);
    assert.match(src, /onExpireRef\s*=\s*useRef\(onExpire\)/);
    assert.match(src, /onErrorRef\s*=\s*useRef\(onError\)/);
    assert.match(src, /onVerifyRef\.current\(token\)/);
    assert.match(src, /onExpireRef\.current\(\)/);
    assert.match(src, /onErrorRef\.current\(\)/);
    assert.match(src, /\},\s*\[siteKey,\s*action\]\s*\);/);
    assert.doesNotMatch(src, /\},\s*\[siteKey,\s*(?:action,\s*)?onVerify/);
  });

  test('frontend TurnstileWidget contract passes matching action to turnstile.render across auth screens', () => {
    const widgetSrc = fs.readFileSync(path.join(__dirname, '../src/components/TurnstileWidget.jsx'), 'utf8');
    const authPageSrc = fs.readFileSync(path.join(__dirname, '../src/components/AuthPage.jsx'), 'utf8');
    const authModalSrc = fs.readFileSync(path.join(__dirname, '../src/components/AuthModal.jsx'), 'utf8');
    const inviteClaimSrc = fs.readFileSync(path.join(__dirname, '../src/components/InviteClaim.jsx'), 'utf8');
    const loginSrc = fs.readFileSync(path.join(__dirname, '../functions/api/auth/login.js'), 'utf8');
    const registerSrc = fs.readFileSync(path.join(__dirname, '../functions/api/auth/register.js'), 'utf8');

    assert.match(widgetSrc, /\.\.\.\(action \? \{ action \} : \{\}\)/);
    assert.match(loginSrc, /action:\s*'login'/);
    assert.match(registerSrc, /action:\s*'register'/);
    assert.match(authPageSrc, /action=\{mode === 'register' \? 'register' : 'login'\}/);
    assert.match(authModalSrc, /action=\{mode === 'register' \? 'register' : 'login'\}/);
    assert.match(inviteClaimSrc, /action=\{authMode === 'register' \? 'register' : 'login'\}/);
  });

  test('AuthPage stabilizes Turnstile callbacks with useCallback', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/components/AuthPage.jsx'), 'utf8');
    assert.match(src, /const handleTurnstileVerify = useCallback\(\(token\) => setTurnstileToken\(token\), \[\]\);/);
    assert.match(src, /const handleTurnstileExpire = useCallback\(\(\) => setTurnstileToken\(''\), \[\]\);/);
    assert.match(src, /onVerify=\{handleTurnstileVerify\}/);
    assert.match(src, /onExpire=\{handleTurnstileExpire\}/);
  });
});
