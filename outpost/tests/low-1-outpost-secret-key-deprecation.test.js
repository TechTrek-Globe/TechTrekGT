import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveIntegrationUserId, hashSecret } from '../functions/utils/apiIntegrations.js';
import * as apiIntegrationsModule from '../functions/utils/apiIntegrations.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const TEST_OUTPOST_SECRET_KEY = 'master-legacy-outpost-secret-key';

function collectSourceFiles(dir, exts) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (exts.some(ext => entry.name.endsWith(ext))) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);

  return {
    _raw: db,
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

describe('LOW-1: Legacy OUTPOST_SECRET_KEY Removal Guard', () => {
  let mockDb;
  const userAId = 'usr-oldest-primary';
  const userBId = 'usr-newer-device';
  const modernKey = 'op_sec_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  beforeEach(async () => {
    mockDb = createMockD1();

    // Seed oldest user (user A, created first)
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, is_admin, created_at)
      VALUES (?, 'oldest@techtrekgt.test', 'dummyhash', 'Oldest User', 'Active', 1, 0, '2025-01-01 00:00:00')
    `).run(userAId);

    // Seed newer user (user B, created later)
    mockDb._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, email_verified, is_admin, created_at)
      VALUES (?, 'newer@techtrekgt.test', 'dummyhash', 'Newer User', 'Active', 1, 0, '2025-06-01 00:00:00')
    `).run(userBId);

    // Seed modern per-installation key for User B in api_integrations
    const modernHash = await hashSecret(modernKey);
    mockDb._raw.prepare(`
      INSERT INTO api_integrations (id, user_id, secret_hash, label, created_at)
      VALUES ('int-modern-device', ?, ?, 'Modern VineScout Device', datetime('now'))
    `).run(userBId, modernHash);
  });

  test('Legacy OUTPOST_SECRET_KEY bound in env is rejected with null (401) and logs no deprecation warning', async () => {
    const logs = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args) => logs.push(args.join(' '));
    console.error = (...args) => logs.push(args.join(' '));

    try {
      const env = {
        DB: mockDb,
        OUTPOST_SECRET_KEY: TEST_OUTPOST_SECRET_KEY
      };

      const resolvedUserId = await resolveIntegrationUserId(TEST_OUTPOST_SECRET_KEY, env);
      assert.strictEqual(resolvedUserId, null, 'Legacy shared secret must return null (401 Unauthorized)');
      assert.strictEqual(logs.length, 0, 'Removed fallback must not emit deprecation or security logs');
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
  });

  test('Modern per-installation key resolves cleanly with zero deprecation warnings', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));

    try {
      const env = {
        DB: mockDb,
        OUTPOST_SECRET_KEY: TEST_OUTPOST_SECRET_KEY
      };

      const resolvedUserId = await resolveIntegrationUserId(modernKey, env);
      assert.strictEqual(resolvedUserId, userBId, 'Modern key resolves accurately to its owner');

      // Verify no deprecation warnings were emitted
      assert.strictEqual(warnings.length, 0);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('Legacy secret is rejected with or without the OUTPOST_SECRET_KEY binding', async () => {
    const envWithoutBinding = {
      DB: mockDb
      // OUTPOST_SECRET_KEY intentionally omitted / deleted from env
    };
    const envWithBinding = {
      DB: mockDb,
      OUTPOST_SECRET_KEY: TEST_OUTPOST_SECRET_KEY
    };

    assert.strictEqual(await resolveIntegrationUserId(TEST_OUTPOST_SECRET_KEY, envWithoutBinding), null, 'Legacy secret rejected without binding');
    assert.strictEqual(await resolveIntegrationUserId(TEST_OUTPOST_SECRET_KEY, envWithBinding), null, 'Legacy secret rejected even when binding exists');

    assert.strictEqual(await resolveIntegrationUserId(modernKey, envWithoutBinding), userBId, 'Modern per-installation key works without binding');
    assert.strictEqual(await resolveIntegrationUserId(modernKey, envWithBinding), userBId, 'Modern per-installation key works with binding');
  });

  test('Outpost functions tree contains zero legacy shared-secret auth references', () => {
    const files = collectSourceFiles(path.join(outpostRoot, 'functions'), ['.js']);
    assert.ok(files.length > 20, `expected to scan the outpost functions tree, found ${files.length} files`);

    const forbidden = ['OUTPOST_SECRET_KEY', 'DISABLE_OUTPOST_SECRET_KEY', 'checkOutpostSecretKey'];
    const offenders = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of forbidden) {
        if (text.includes(token)) {
          offenders.push(`${path.relative(outpostRoot, file)}: ${token}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `Legacy shared-secret auth remnants found:\n${offenders.join('\n')}`);
    assert.equal(Object.prototype.hasOwnProperty.call(apiIntegrationsModule, 'checkOutpostSecretKey'), false, 'checkOutpostSecretKey export must stay removed');
  });
});
