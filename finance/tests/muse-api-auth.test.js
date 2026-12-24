import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockD1 } from './helpers/mockD1.js';
import { validateMuseApiKey, resolveMuseUser, setMuseAuthPayload, isMuseAuthRequest } from '../functions/api/muse/auth.js';
import { isMuseAuthRequest as isCanonicalMuseAuthRequest, getMuseAuthPayload } from '../functions/utils/auth.js';

const OWNER_ID = 'usr-muse-owner';
const KEY = 'test-muse-secret-key';

function makeEnv(db, overrides = {}) {
  return { DB: db, MUSE_API_KEY: KEY, MUSE_OWNER_USER_ID: OWNER_ID, ...overrides };
}

function seedUser(db, id = OWNER_ID, status = 'Active') {
  db._raw.prepare('INSERT INTO users (id, email, password_hash, name, status) VALUES (?, ?, ?, ?, ?)').run(id, `${id}@techtrekgt.test`, 'hash', 'Muse Owner', status);
}

function makeRequest({ key = null, bearer = null, cookie = null } = {}) {
  const headers = {};
  if (key) headers['X-Muse-Api-Key'] = key;
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
  if (cookie) headers['Cookie'] = cookie;
  return new Request('https://techtrekgt.com/api/accounts', { headers });
}

test('MUSE auth: missing key returns status none (no cookie purge)', async () => {
  const db = createMockD1();
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest(), env);
  assert.equal(res.status, 'none');
});

test('MUSE auth: cookie + key returns HTTP 400', async () => {
  const db = createMockD1();
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ key: KEY, cookie: 'auth_token=abc' }), env);
  assert.equal(res.status, 'error');
  assert.equal(res.response.status, 400);
  const body = await res.response.json();
  assert.match(body.error, /Multiple credentials/);
});

test('MUSE auth: invalid key returns HTTP 401 (no cookie purge header)', async () => {
  const db = createMockD1();
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ key: 'wrong-key' }), env);
  assert.equal(res.status, 'error');
  assert.equal(res.response.status, 401);
  assert.equal(res.response.headers.get('Set-Cookie'), null);
});

test('MUSE auth: valid key resolves owner user', async () => {
  const db = createMockD1();
  seedUser(db);
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ key: KEY }), env);
  assert.equal(res.status, 'ok');
  assert.equal(res.user.userId, OWNER_ID);
  assert.ok(res.fingerprint);
});

test('MUSE auth: Bearer token equal to key resolves owner', async () => {
  const db = createMockD1();
  seedUser(db);
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ bearer: KEY }), env);
  assert.equal(res.status, 'ok');
  assert.equal(res.user.userId, OWNER_ID);
});

test('MUSE auth: missing owner user returns HTTP 403', async () => {
  const db = createMockD1();
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ key: KEY }), env);
  assert.equal(res.status, 'error');
  assert.equal(res.response.status, 403);
});

test('MUSE auth: suspended owner returns HTTP 403', async () => {
  const db = createMockD1();
  seedUser(db, OWNER_ID, 'Suspended');
  const env = makeEnv(db);
  const res = await validateMuseApiKey(makeRequest({ key: KEY }), env);
  assert.equal(res.status, 'error');
  assert.equal(res.response.status, 403);
});

test('MUSE auth: unconfigured (missing key secret) returns HTTP 500', async () => {
  const db = createMockD1();
  const env = { DB: db };
  const res = await validateMuseApiKey(makeRequest({ key: KEY }), env);
  assert.equal(res.status, 'error');
  assert.equal(res.response.status, 500);
});

test('MUSE auth: case-insensitive status checks reject suspended/inactive and allow active', async () => {
  for (const status of ['suspended', 'SUSPENDED', 'Inactive']) {
    const db = createMockD1();
    seedUser(db, OWNER_ID, status);
    const res = await validateMuseApiKey(makeRequest({ key: KEY }), makeEnv(db));
    assert.equal(res.status, 'error', `status ${status} should be rejected`);
    assert.equal(res.response.status, 403, `status ${status} should return 403`);
  }
  const db = createMockD1();
  seedUser(db, OWNER_ID, 'active');
  const res = await validateMuseApiKey(makeRequest({ key: KEY }), makeEnv(db));
  assert.equal(res.status, 'ok');
});

test('MUSE auth: WeakMap bridge is shared with functions/utils/auth.js', () => {
  const req = makeRequest({ key: KEY });
  const entry = { payload: { userId: OWNER_ID }, user: { id: OWNER_ID } };
  setMuseAuthPayload(req, entry);
  assert.equal(isMuseAuthRequest(req), true);
  assert.equal(isCanonicalMuseAuthRequest(req), true);
  assert.deepEqual(getMuseAuthPayload(req), entry);
});
