import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestPost as adminUserStatus } from '../functions/api/admin/user-status.js';
import { onRequestPost as adminUserVerify } from '../functions/api/admin/user-verify.js';
import { handleUserDelete } from '../functions/api/admin/user-delete.js';
import { onRequestGet as adminAuditGet } from '../functions/api/admin/audit.js';
import { hashPassword, issueSession } from '../functions/utils/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const schemaSql = fs.readFileSync(path.join(__dirname, '../finance-schema.sql'), 'utf8');

const TEST_JWT_SECRET = 'admin-stepup-test-jwt-secret-32-bytes!';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(`
    CREATE TABLE IF NOT EXISTS finance_admin_audit (
      id            TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      action        TEXT NOT NULL,
      reason        TEXT,
      ip            TEXT,
      user_agent    TEXT,
      request_id    TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return {
    _raw: db,
    prepare(sql) {
      let bound = [];
      return {
        bind(...p) { bound = p; return this; },
        async first() { return db.prepare(sql).get(...bound) || null; },
        async all() { return { results: db.prepare(sql).all(...bound) }; },
        async run() {
          const info = db.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes }, changes: info.changes };
        }
      };
    },
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }
  };
}

describe('Tranche 1: Admin step-up re-auth + append-only audit (FIN-SEC-05)', () => {
  let db;
  let env;
  const adminId = 'usr-admin-stepup';
  const adminPass = 'AdminPass123!';
  const targetId = 'usr-target-stepup';
  let adminHeaders;

  beforeEach(async () => {
    db = createMockD1();
    const adminHash = await hashPassword(adminPass);
    const targetHash = await hashPassword('TargetPass123!');
    await db.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(adminId, 'admin@example.com', adminHash, 'Admin', 'admin', 0, 'Active', 1).run();
    await db.prepare(
      'INSERT INTO users (id, email, password_hash, name, role, token_version, status, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(targetId, 'target@example.com', targetHash, 'Target', 'user', 0, 'Active', 0).run();

    const admin = { id: adminId, email: 'admin@example.com', name: 'Admin', role: 'admin', token_version: 0 };
    const { token, csrf } = await issueSession({ DB: db, JWT_SECRET: TEST_JWT_SECRET }, admin, { rememberMe: false });
    adminHeaders = {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:5173',
      Cookie: `auth_token=${token}; csrf_token=${csrf}`,
      'X-CSRF-Token': csrf
    };
    env = { DB: db, JWT_SECRET: TEST_JWT_SECRET, ENVIRONMENT: 'development' };
  });

  test('user-status rejects missing confirmation with 400', async () => {
    const req = new Request('http://localhost/api/admin/user-status', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: targetId, status: 'Suspended', stepUpPassword: adminPass })
    });
    const res = await adminUserStatus({ request: req, env, ctx: {}, params: {}, requestId: 'r1' });
    assert.strictEqual(res.status, 400);
  });

  test('user-status rejects wrong step-up password with 401', async () => {
    const req = new Request('http://localhost/api/admin/user-status', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: targetId, status: 'Suspended', confirmation: true, stepUpPassword: 'WrongPass123!' })
    });
    const res = await adminUserStatus({ request: req, env, ctx: {}, params: {}, requestId: 'r2' });
    assert.strictEqual(res.status, 401);
  });

  test('user-status suspends with valid step-up and writes an audit row', async () => {
    const req = new Request('http://localhost/api/admin/user-status', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: targetId, status: 'Suspended', confirmation: true, stepUpPassword: adminPass })
    });
    const res = await adminUserStatus({ request: req, env, ctx: {}, params: {}, requestId: 'r3' });
    assert.strictEqual(res.status, 200);

    const updated = await db.prepare('SELECT status FROM users WHERE id = ?').bind(targetId).first();
    assert.strictEqual(updated.status, 'Suspended');

    const audit = await db.prepare(
      'SELECT actor_user_id, target_user_id, action FROM finance_admin_audit WHERE request_id = ?'
    ).bind('r3').first();
    assert.ok(audit, 'audit row must be written');
    assert.strictEqual(audit.actor_user_id, adminId);
    assert.strictEqual(audit.target_user_id, targetId);
    assert.strictEqual(audit.action, 'suspend');
  });

  test('user-verify writes an audit row with actor from session', async () => {
    const req = new Request('http://localhost/api/admin/user-verify', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: targetId, confirmation: true, stepUpPassword: adminPass })
    });
    const res = await adminUserVerify({ request: req, env, ctx: {}, requestId: 'r4' });
    assert.strictEqual(res.status, 200);

    const audit = await db.prepare(
      'SELECT actor_user_id, action FROM finance_admin_audit WHERE request_id = ?'
    ).bind('r4').first();
    assert.ok(audit);
    assert.strictEqual(audit.actor_user_id, adminId);
    assert.strictEqual(audit.action, 'verify_email');
  });

  test('user-delete requires step-up and writes an audit row', async () => {
    const req = new Request('http://localhost/api/admin/user-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ userId: targetId, confirmation: true, stepUpPassword: adminPass })
    });
    const res = await handleUserDelete({ request: req, env, ctx: {}, requestId: 'r5' });
    assert.strictEqual(res.status, 200);

    const deleted = await db.prepare('SELECT id FROM users WHERE id = ?').bind(targetId).first();
    assert.strictEqual(deleted, null);

    const audit = await db.prepare(
      'SELECT actor_user_id, action FROM finance_admin_audit WHERE request_id = ?'
    ).bind('r5').first();
    assert.ok(audit);
    assert.strictEqual(audit.actor_user_id, adminId);
    assert.strictEqual(audit.action, 'delete');
  });

  test('GET /api/admin/audit rejects unauthenticated callers with 401', async () => {
    const req = new Request('http://localhost/api/admin/audit', { method: 'GET' });
    const res = await adminAuditGet({ request: req, env, ctx: {}, requestId: 'a1' });
    assert.strictEqual(res.status, 401);
  });

  test('GET /api/admin/audit rejects non-admin callers with 403', async () => {
    const targetUser = { id: targetId, email: 'target@example.com', name: 'Target', role: 'user', token_version: 0 };
    const { token, csrf } = await issueSession({ DB: db, JWT_SECRET: TEST_JWT_SECRET }, targetUser, { rememberMe: false });
    const req = new Request('http://localhost/api/admin/audit', {
      method: 'GET',
      headers: { Cookie: `auth_token=${token}; csrf_token=${csrf}` }
    });
    const res = await adminAuditGet({ request: req, env, ctx: {}, requestId: 'a2' });
    assert.strictEqual(res.status, 403);
  });

  test('GET /api/admin/audit rejects MUSE API key callers with 403', async () => {
    const req = new Request('http://localhost/api/admin/audit', {
      method: 'GET',
      headers: { 'X-Muse-Api-Key': 'some-muse-key' }
    });
    const res = await adminAuditGet({ request: req, env, ctx: {}, requestId: 'a3' });
    assert.strictEqual(res.status, 403);
  });

  test('GET /api/admin/audit returns audit rows for admin cookie callers', async () => {
    await db.prepare(
      'INSERT INTO finance_admin_audit (id, actor_user_id, target_user_id, action, reason, request_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind('aud-1', adminId, targetId, 'verify_email', 'manual check', 'req-aud-1').run();

    const req = new Request('http://localhost/api/admin/audit', {
      method: 'GET',
      headers: adminHeaders
    });
    const res = await adminAuditGet({ request: req, env, ctx: {}, requestId: 'a4' });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.entries));
    assert.strictEqual(data.entries.length, 1);
    assert.strictEqual(data.entries[0].id, 'aud-1');
    assert.strictEqual(data.entries[0].action, 'verify_email');
    assert.strictEqual(data.entries[0].actor_user_id, adminId);
    assert.strictEqual(data.entries[0].target_user_id, targetId);
  });
});
