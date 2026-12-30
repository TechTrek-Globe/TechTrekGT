import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createToken, clearMemoryUserCache } from '../functions/utils/auth.js';

const TEST_KEY = 'test-muse-finance-key-0123456789abcdef';
const OWNER_ID = 'usr-1785511589441-3fvgv';
const JWT_SECRET = 'test-jwt-secret-for-muse-fallthrough';

function createMockDb({ userRow = null, backupRow = null, ledgerRow = null } = {}) {
  const executed = [];
  const prepare = (sql) => {
    const stmt = {
      sql,
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      async first() {
        executed.push({ op: 'first', sql, args: this.args });
        if (sql.includes('FROM users WHERE id = ?')) {
          return userRow && userRow.id === this.args[0] ? userRow : null;
        }
        if (sql.includes('FROM finance_ledgers WHERE id = ?')) {
          return ledgerRow;
        }
        if (sql.includes('FROM user_backups WHERE id = ?')) {
          return backupRow;
        }
        return null;
      },
      async all() {
        executed.push({ op: 'all', sql, args: this.args });
        return { results: [] };
      },
      async run() {
        executed.push({ op: 'run', sql, args: this.args });
        return { meta: { changes: 1 } };
      }
    };
    return stmt;
  };
  return {
    executed,
    prepare,
    async batch(stmts) {
      return stmts.map(() => ({ meta: { changes: 1 } }));
    }
  };
}

function baseUser(overrides = {}) {
  return {
    id: OWNER_ID,
    email: 'owner@techtrekgt.com',
    name: 'Owner',
    role: 'user',
    token_version: 1,
    status: 'Active',
    email_verified: 1,
    pending_email: null,
    security_question: null,
    hasSecurityQuestion: 0,
    ...overrides
  };
}

function makeEnv(db, overrides = {}) {
  return {
    ENVIRONMENT: 'production',
    JWT_SECRET,
    MUSE_API_KEY: TEST_KEY,
    MUSE_OWNER_USER_ID: OWNER_ID,
    DB: db,
    ...overrides
  };
}

test('Finance Muse API: valid X-Muse-Api-Key accesses GET /finance/api/finance/ledgers', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.ledgers[0].id, OWNER_ID);
  assert.equal(body.ledgers[0].role, 'owner');
});

test('Finance Muse API: valid Authorization Bearer accesses GET /finance/api/sync/restore', async () => {
  clearMemoryUserCache();
  const storedBudget = { accounts: [], people: [], bills: [], transactions: [], dailyMatrix: {} };
  const db = createMockDb({
    userRow: baseUser({ status: 'active' }),
    backupRow: {
      data: JSON.stringify(storedBudget),
      updated_at: '2026-12-23T00:00:00.000Z',
      updated_at_ms: 1798000000000
    }
  });
  const req = new Request('https://techtrekgt.com/finance/api/sync/restore', {
    method: 'GET',
    headers: { Authorization: `Bearer ${TEST_KEY}` }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.version, 1798000000000);
});

test('Finance Muse API: write route POST /finance/api/sync/delta succeeds without CSRF cookie', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser({ status: 'ACTIVE' }) });
  const req = new Request('https://techtrekgt.com/finance/api/sync/delta', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Muse-Api-Key': TEST_KEY
    },
    body: JSON.stringify({
      mutations: [{ op: 'upsert_matrix_cell', key: 'acc1_2026-12_1_other_amount', numValue: 42.5 }]
    })
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.ops, 1);
});

test('Finance Muse API: invalid X-Muse-Api-Key returns 401 with zero Set-Cookie headers', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': 'wrong-key' }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Finance Muse API: invalid non-JWT Bearer returns 401 with zero Set-Cookie headers', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { Authorization: 'Bearer not-a-jwt-and-not-muse-key' }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Finance Muse API: valid 3-segment JWT Bearer falls through to standard JWT auth', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const { token } = await createToken(
    { userId: OWNER_ID, email: 'owner@techtrekgt.com', name: 'Owner', role: 'user', tv: 1 },
    JWT_SECRET
  );
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
});

test('Finance Muse API: mixed auth_token cookie + X-Muse-Api-Key returns 400 with zero Set-Cookie', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: {
      Cookie: 'auth_token=some.jwt.cookie',
      'X-Muse-Api-Key': TEST_KEY
    }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Finance Muse API: unconfigured secret with X-Muse-Api-Key returns 500', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db, { MUSE_API_KEY: '' }), {});
  assert.equal(res.status, 500);
});

test('Finance Muse API: suspended owner (case-insensitive) returns 403', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser({ status: 'suspended' }) });
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Finance Muse API: admin and auth lifecycle routes reject X-Muse-Api-Key (cookie-only)', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser({ role: 'admin' }) });

  const adminReq = new Request('https://techtrekgt.com/finance/api/admin/stats', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const adminRes = await worker.fetch(adminReq, makeEnv(db, { ENVIRONMENT: 'development' }), {});
  assert.equal(adminRes.status, 401);

  const meReq = new Request('https://techtrekgt.com/finance/api/auth/me', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const meRes = await worker.fetch(meReq, makeEnv(db), {});
  assert.equal(meRes.status, 401);
});

test('Finance Muse API: repeated invalid X-Muse-Api-Key returns 429 with Retry-After', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const mockDO = {
    idFromName(name) { return { name }; },
    get() {
      return {
        async fetch() {
          return new Response(JSON.stringify({ allowed: false, retryAfter: 60 }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    }
  };
  const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: {
      'X-Muse-Api-Key': 'wrong-key',
      'CF-Connecting-IP': '198.51.100.99'
    }
  });
  const res = await worker.fetch(req, makeEnv(db, { RATE_LIMITER: mockDO }), {});
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '60');
});

test('Finance Muse API: invalid key triggers 429 + Retry-After within <= 12 attempts while valid key succeeds', async () => {
  clearMemoryUserCache();
  const db = createMockDb({ userRow: baseUser() });
  const counts = new Map();
  const statefulDO = {
    idFromName(name) { return { name }; },
    get(id) {
      return {
        async fetch(_url, init) {
          const { max, window: win } = JSON.parse(init.body);
          const current = counts.get(id.name) || 0;
          if (current >= max) {
            return new Response(JSON.stringify({ allowed: false, retryAfter: win }), {
              headers: { 'Content-Type': 'application/json' }
            });
          }
          counts.set(id.name, current + 1);
          return new Response(JSON.stringify({ allowed: true }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    }
  };
  const env = makeEnv(db, { RATE_LIMITER: statefulDO });
  let first429Attempt = null;
  let retryAfter = null;

  for (let i = 1; i <= 12; i++) {
    const req = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
      method: 'GET',
      headers: {
        'X-Muse-Api-Key': 'wrong-key',
        'CF-Connecting-IP': '198.51.100.77'
      }
    });
    const res = await worker.fetch(req, env, {});
    if (res.status === 429) {
      first429Attempt = i;
      retryAfter = res.headers.get('Retry-After');
      break;
    }
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null);
  }

  assert.ok(first429Attempt !== null && first429Attempt <= 12, `Expected 429 within <= 12 attempts, got ${first429Attempt}`);
  assert.equal(first429Attempt, 11);
  assert.ok(retryAfter && Number(retryAfter) > 0, `Expected positive Retry-After header, got ${retryAfter}`);

  const validReq = new Request('https://techtrekgt.com/finance/api/finance/ledgers', {
    method: 'GET',
    headers: {
      'X-Muse-Api-Key': TEST_KEY,
      'CF-Connecting-IP': '198.51.100.77'
    }
  });
  const validRes = await worker.fetch(validReq, env, {});
  assert.equal(validRes.status, 200);
});

test('FIN-SEC-06: GET /finance/api/accounts with invalid X-Muse-Api-Key rate-limits per IP in D1 (429 + Retry-After <= 12)', async () => {
  clearMemoryUserCache();
  const rateBuckets = new Map();
  const db = createMockDb({
    userRow: baseUser({ status: 'active' }),
    backupRow: {
      id: OWNER_ID,
      version: 1,
      updated_at: '2026-12-30T00:00:00Z',
      data: JSON.stringify({ accounts: [{ id: 'acc-1', name: 'Checking', balance: 100 }], people: [], bills: [], transactions: [], dailyMatrix: {} })
    }
  });
  const origPrepare = db.prepare;
  db.prepare = (sql) => {
    if (sql.includes('muse_rate_limits')) {
      const stmt = {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async run() {
          return { meta: { changes: 1 } };
        },
        async first() {
          if (sql.includes('INSERT INTO muse_rate_limits')) {
            const key = this.args[0];
            const next = (rateBuckets.get(key) || 0) + 1;
            rateBuckets.set(key, next);
            return { count: next };
          }
          return null;
        }
      };
      return stmt;
    }
    return origPrepare(sql);
  };

  const kv = new Map();
  const env = makeEnv(db, {
    RATE_LIMIT_KV: {
      async get(k) { return kv.get(k) ?? null; },
      async put(k, v) { kv.set(k, v); }
    }
  });
  let first429Attempt = null;
  let retryAfter = null;

  for (let i = 1; i <= 12; i++) {
    const req = new Request('https://techtrekgt.com/finance/api/accounts', {
      method: 'GET',
      headers: {
        'X-Muse-Api-Key': 'invalid-live-probe-key',
        'CF-Connecting-IP': '203.0.113.42'
      }
    });
    const res = await worker.fetch(req, env, {});
    if (res.status === 429) {
      first429Attempt = i;
      retryAfter = res.headers.get('Retry-After');
      break;
    }
    assert.equal(res.status, 401);
  }

  assert.ok(first429Attempt !== null && first429Attempt <= 12, `Expected 429 within <= 12 attempts, got ${first429Attempt}`);
  assert.equal(first429Attempt, 11);
  assert.ok(retryAfter && Number(retryAfter) > 0, `Expected positive Retry-After header, got ${retryAfter}`);

  const validReq = new Request('https://techtrekgt.com/finance/api/accounts', {
    method: 'GET',
    headers: {
      'X-Muse-Api-Key': TEST_KEY,
      'CF-Connecting-IP': '203.0.113.42'
    }
  });
  const validRes = await worker.fetch(validReq, env, {});
  assert.equal(validRes.status, 200);
});
