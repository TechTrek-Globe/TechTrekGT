import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createToken } from '../functions/utils/auth.js';

const TEST_KEY = 'test-muse-wayfinder-key-0123456789abcdef';
const OWNER_ID = 'usr-1785511589441-3fvgv';
const JWT_SECRET = 'test-jwt-secret-for-wayfinder-fallthrough';

function createMockDb({ userRow = null } = {}) {
  const prepare = (sql) => {
    const stmt = {
      sql,
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      async first() {
        if (sql.includes('FROM users WHERE id = ?')) {
          return userRow && userRow.id === this.args[0] ? userRow : null;
        }
        if (sql.includes('FROM wayfinder_journeys')) {
          return {
            id: 'poland-christmas-2026',
            slug: 'poland-christmas-2026',
            title: 'Poland Christmas 2026',
            created_by: OWNER_ID,
            visibility: 'public'
          };
        }
        return null;
      },
      async all() {
        if (sql.includes('FROM wayfinder_journeys')) {
          return {
            results: [{
              id: 'poland-christmas-2026',
              slug: 'poland-christmas-2026',
              title: 'Poland Christmas 2026',
              created_by: OWNER_ID,
              visibility: 'public'
            }]
          };
        }
        return { results: [] };
      },
      async run() {
        return { meta: { changes: 1 } };
      }
    };
    return stmt;
  };
  return {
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
    is_admin: 0,
    api_key_enabled: 1,
    status: 'Active',
    token_version: 1,
    security_question: null,
    security_answer_hash: null,
    ...overrides
  };
}

function makeEnv(db, overrides = {}) {
  return {
    JWT_SECRET,
    MUSE_API_KEY: TEST_KEY,
    MUSE_OWNER_USER_ID: OWNER_ID,
    DB: db,
    ...overrides
  };
}

test('Wayfinder Muse API: valid X-Muse-Api-Key accesses GET /wayfinder/api/wayfinder/journeys', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.journeys));
  assert.equal(body.journeys[0].slug, 'poland-christmas-2026');
});

test('Wayfinder Muse API: valid Authorization Bearer accesses GET /wayfinder/api/wayfinder/bookmarks', async () => {
  const db = createMockDb({ userRow: baseUser({ status: 'active' }) });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/bookmarks?journey_id=poland-christmas-2026', {
    method: 'GET',
    headers: { Authorization: `Bearer ${TEST_KEY}` }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
});

test('Wayfinder Muse API: write route PUT /wayfinder/api/wayfinder/itinerary/order succeeds with X-Muse-Api-Key', async () => {
  const db = createMockDb({ userRow: baseUser({ status: 'ACTIVE' }) });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/itinerary/order', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Muse-Api-Key': TEST_KEY
    },
    body: JSON.stringify({
      journey_id: 'poland-christmas-2026',
      day_number: 1,
      order_keys: ['pub-1-arrival', 'acc-1']
    })
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
});

test('Wayfinder Muse API: invalid X-Muse-Api-Key returns 401 with zero Set-Cookie headers', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': 'wrong-key' }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Wayfinder Muse API: invalid non-JWT Bearer returns 401 with zero Set-Cookie headers', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { Authorization: 'Bearer not-a-jwt-and-not-muse-key' }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Wayfinder Muse API: valid 3-segment JWT Bearer falls through to standard JWT auth', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const token = await createToken(
    { userId: OWNER_ID, email: 'owner@techtrekgt.com', tv: 1 },
    JWT_SECRET
  );
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.journeys));
});

test('Wayfinder Muse API: mixed auth_token cookie + X-Muse-Api-Key returns 400 with zero Set-Cookie', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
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

test('Wayfinder Muse API: unconfigured secret with X-Muse-Api-Key returns 500', async () => {
  const db = createMockDb({ userRow: baseUser() });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db, { MUSE_API_KEY: '' }), {});
  assert.equal(res.status, 500);
});

test('Wayfinder Muse API: suspended owner (case-insensitive) returns 403', async () => {
  const db = createMockDb({ userRow: baseUser({ status: 'SUSPENDED' }) });
  const req = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/journeys', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const res = await worker.fetch(req, makeEnv(db), {});
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('Wayfinder Muse API: admin and auth lifecycle routes reject X-Muse-Api-Key (cookie-only)', async () => {
  const db = createMockDb({ userRow: baseUser({ role: 'admin', is_admin: 1 }) });

  const adminWfReq = new Request('https://techtrekgt.com/wayfinder/api/wayfinder/admin/users', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const adminWfRes = await worker.fetch(adminWfReq, makeEnv(db), {});
  assert.equal(adminWfRes.status, 401);

  const adminRootReq = new Request('https://techtrekgt.com/wayfinder/api/admin/users', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const adminRootRes = await worker.fetch(adminRootReq, makeEnv(db), {});
  assert.equal(adminRootRes.status, 401);

  const meReq = new Request('https://techtrekgt.com/wayfinder/api/auth/me', {
    method: 'GET',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const meRes = await worker.fetch(meReq, makeEnv(db), {});
  assert.equal(meRes.status, 401);

  const delReq = new Request('https://techtrekgt.com/wayfinder/api/auth/delete-account', {
    method: 'POST',
    headers: { 'X-Muse-Api-Key': TEST_KEY }
  });
  const delRes = await worker.fetch(delReq, makeEnv(db), {});
  assert.equal(delRes.status, 401);
});
