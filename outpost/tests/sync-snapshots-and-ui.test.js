import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createToken } from '../functions/utils/auth.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { getEbayPublishAction } from '../functions/utils/syncModel.js';
import {
  normalizeDescriptionForSnapshot,
  normalizeAspectsForSnapshot,
  extractImageIdentity,
  normalizePhotosForSnapshot,
  describePhotoDiff,
  normalizePriceCents,
  normalizeTitleForSnapshot,
  normalizeAuthenticatorForSnapshot,
  normalizeAspectKeyAlias,
  normalizeListingStatusForSnapshot,
  buildSnapshotPair,
  compareThreeWay,
  SNAPSHOT_FIELDS,
  PUSHABLE_SNAPSHOT_FIELDS
} from '../functions/utils/syncSnapshot.js';
import { toIsoUtc, formatEasternDateTime, formatEasternDate, formatRelativeAge } from '../src/utils/dateFormat.js';
import { groupAuditOperations, summarizeDescriptionDiff, buildSandboxedDescriptionSrcDoc } from '../src/utils/auditDisplay.js';
import {
  onRequestPost as reconcileInventoryPost,
  onRequestEstablishBaseline,
  onRequestDismissFields,
  onRequestGetLatest,
  getListedCountsBreakdown
} from '../functions/api/ebay/reconcile-inventory.js';
import { onRequestPost as syncAllPost } from '../functions/api/ebay/sync-all.js';
import { onRequestPost as syncPreviewPost } from '../functions/api/ebay/sync-preview.js';
import { onRequestPost as syncApplyPost } from '../functions/api/ebay/sync-apply.js';
import { onRequestPost as syncUndoPost } from '../functions/api/ebay/sync-undo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');
const auctionSchema = fs.readFileSync(path.join(outpostRoot, 'auction-schema.sql'), 'utf8');
const migration0023Sql = fs.readFileSync(path.join(outpostRoot, 'migrations/0023_ebay_sync_snapshots.sql'), 'utf8');

const JWT_SECRET = 'test-jwt-secret-sync-snapshots-0023-32-bytes!';
const ENC_KEY = 'test-enc-key-sync-snapshots-0023-32-bytes!!';
const USER_ID = 'usr-snap-1';
const WRITE_SCOPES = 'https://api.ebay.com/oauth/api_scope https://api.ebay.com/oauth/api_scope/sell.inventory';

function createMockD1(schemaSql = auctionSchema) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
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
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        }
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
}

function jsonRes(body, status = 200) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeReq(url, { method = 'POST', cookie = '', body = undefined } = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

describe('Snapshot normalization rules', () => {
  test('description normalization ignores HTML entities and reflow whitespace', () => {
    const a = '<div>  Hello&nbsp;&amp;\n  World!  </div>\n  <p>Line&#39;s   two</p>';
    const b = '<div>Hello & World!</div><p>Line\'s two</p>';
    assert.equal(normalizeDescriptionForSnapshot(a), normalizeDescriptionForSnapshot(b));
  });

  test('aspects normalization sorts keys and values case-insensitively and trims', () => {
    const a = { 'Team ': [' Braves', 'Atlanta'], 'Brand': ['NECA'] };
    const b = { brand: ['NECA'], team: ['Atlanta', 'Braves'] };
    assert.deepEqual(normalizeAspectsForSnapshot(a), normalizeAspectsForSnapshot(b));
  });

  test('photo identity ignores eBay size suffix and set_id query differences', () => {
    const u1 = 'https://i.ebayimg.com/images/g/AbCdEf123/s-l1600.jpg?set_id=8800005007';
    const u2 = 'https://i.ebayimg.com/images/g/AbCdEf123/s-l500.webp?set_id=9999';
    assert.equal(extractImageIdentity(u1), 'ebayimg:/images/g/AbCdEf123');
    assert.equal(extractImageIdentity(u1), extractImageIdentity(u2));

    // Reorder non-cover photos vs cover change vs add/remove
    const p1 = normalizePhotosForSnapshot([
      'https://i.ebayimg.com/images/g/AAA/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/BBB/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/CCC/s-l1600.jpg'
    ]);
    const pReorderedNonCover = normalizePhotosForSnapshot([
      'https://i.ebayimg.com/images/g/AAA/s-l500.jpg',
      'https://i.ebayimg.com/images/g/CCC/s-l500.jpg',
      'https://i.ebayimg.com/images/g/BBB/s-l500.jpg'
    ]);
    const diffNonCover = describePhotoDiff(p1, pReorderedNonCover);
    assert.equal(diffNonCover.cover_changed, false);
    assert.equal(diffNonCover.reordered_non_cover, true);
    assert.deepEqual(diffNonCover.added, []);
    assert.deepEqual(diffNonCover.removed, []);

    const pCoverChanged = normalizePhotosForSnapshot([
      'https://i.ebayimg.com/images/g/BBB/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/AAA/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/CCC/s-l1600.jpg'
    ]);
    const diffCover = describePhotoDiff(p1, pCoverChanged);
    assert.equal(diffCover.cover_changed, true);

    const pAdded = normalizePhotosForSnapshot([
      'https://i.ebayimg.com/images/g/AAA/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/BBB/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/CCC/s-l1600.jpg',
      'https://i.ebayimg.com/images/g/DDD/s-l1600.jpg'
    ]);
    const diffAdded = describePhotoDiff(p1, pAdded);
    assert.deepEqual(diffAdded.added, ['ebayimg:/images/g/DDD']);
  });

  test('price normalizes to integer cents and title keeps emoji/punctuation', () => {
    assert.equal(normalizePriceCents(39.99), 3999);
    assert.equal(normalizePriceCents('74.94'), 7494);
    assert.equal(normalizePriceCents(null), null);
    assert.equal(normalizeTitleForSnapshot('  Signed   Bat!  🔥 '), 'Signed Bat! 🔥');
    assert.notEqual(normalizeTitleForSnapshot('Signed Bat!'), normalizeTitleForSnapshot('Signed Bat'));
  });

  test('Outpost-only fields are excluded from SNAPSHOT_FIELDS and PUSHABLE_SNAPSHOT_FIELDS', () => {
    for (const opOnly of ['floor_price', 'min_sell_price', 'unit_price', 'true_total_cost', 'target_net', 'notes', 'storage_location']) {
      assert.equal(SNAPSHOT_FIELDS.includes(opOnly), false);
      assert.equal(PUSHABLE_SNAPSHOT_FIELDS.has(opOnly), false);
    }
    assert.equal(PUSHABLE_SNAPSHOT_FIELDS.has('listing_status'), false, 'listing_status is eBay-authoritative, never push_available');
  });
});

describe('Three-way compare fixture tests', () => {
  const baseItem = {
    id: 'item-3w-1',
    ebay_listing_id: '336796769215',
    ebay_inventory_sku: 'OP-ACUNA-1'
  };

  async function makeSnap(outpost, ebay) {
    const pair = await buildSnapshotPair(outpost, ebay);
    return {
      ebay_listing_id: baseItem.ebay_listing_id,
      ebay_inventory_sku: baseItem.ebay_inventory_sku,
      outpost_snapshot_json: JSON.stringify(pair.outpost_snapshot),
      ebay_snapshot_json: JSON.stringify(pair.ebay_snapshot),
      outpost_field_hashes_json: JSON.stringify(pair.outpost_field_hashes),
      ebay_field_hashes_json: JSON.stringify(pair.ebay_field_hashes)
    };
  }

  test('legitimate Acuna title representation difference reads no_changes when neither side moved', async () => {
    const outpost = { title: 'Ronald Acuna Jr. Signed "El Abusador" Braves', description: '', aspects: {}, current_list_price: 225, quantity: 1, listing_status: 'Active', image_urls: [] };
    const ebay = { title: 'Ronald Acuna Jr Signed Braves Jersey El Abusador JSA Authenticated', description: '<p>Full HTML</p>', aspects: { Brand: ['Nike'] }, current_list_price: 225, quantity: 1, listing_status: 'Active', image_urls: ['https://i.ebayimg.com/images/g/AC1/s-l1600.jpg'] };
    const snap = await makeSnap(outpost, ebay);
    const res = await compareThreeWay(snap, baseItem, outpost, ebay);
    assert.equal(res.outcome, 'no_changes');
  });

  test('eBay-moved only produces pull_available naming the exact field', async () => {
    const outpost = { title: 'Mask', current_list_price: 39, quantity: 1, listing_status: 'Active', cert_number: 'A1' };
    const ebay = { title: 'Mask', current_list_price: 39, quantity: 1, listing_status: 'Active', cert_number: 'A1' };
    const snap = await makeSnap(outpost, ebay);
    const res = await compareThreeWay(snap, baseItem, outpost, { ...ebay, current_list_price: 45 });
    assert.equal(res.outcome, 'pull_available');
    assert.deepEqual(res.field_summary.pull_fields, ['current_list_price']);
    assert.deepEqual(res.field_summary.push_fields, []);
  });

  test('Outpost-moved only on pushable field produces push_available; non-pushable listing_status does not', async () => {
    const outpost = { title: 'Mask', current_list_price: 39, quantity: 1, listing_status: 'Active' };
    const ebay = { title: 'Mask', current_list_price: 39, quantity: 1, listing_status: 'Active' };
    const snap = await makeSnap(outpost, ebay);
    const pushRes = await compareThreeWay(snap, baseItem, { ...outpost, title: 'Mask Updated' }, ebay);
    assert.equal(pushRes.outcome, 'push_available');
    assert.deepEqual(pushRes.field_summary.push_fields, ['title']);

    const statusOnlyRes = await compareThreeWay(snap, baseItem, { ...outpost, listing_status: 'Draft' }, ebay);
    assert.equal(statusOnlyRes.outcome, 'no_changes');
  });

  test('both moved differently produces conflict; both moved to same effective value reads no_changes', async () => {
    const outpost = { title: 'Mask', current_list_price: 39, quantity: 1 };
    const ebay = { title: 'Mask', current_list_price: 39, quantity: 1 };
    const snap = await makeSnap(outpost, ebay);

    const conflict = await compareThreeWay(
      snap,
      baseItem,
      { ...outpost, current_list_price: 49 },
      { ...ebay, current_list_price: 55 }
    );
    assert.equal(conflict.outcome, 'conflict');
    assert.deepEqual(conflict.field_summary.conflict_fields, ['current_list_price']);

    const converged = await compareThreeWay(
      snap,
      baseItem,
      { ...outpost, current_list_price: 49 },
      { ...ebay, current_list_price: 49.00 }
    );
    assert.equal(converged.outcome, 'no_changes');
    assert.equal(converged.has_converged_fields, true);
  });

  test('one-sided backfill matching the other side resolves to no_changes (converged), not push_available or pull_available', async () => {
    const outpostBaseline = {
      title: 'Signed Mini Helmet',
      description: '',
      aspects: {},
      category_id: null,
      current_list_price: 65,
      quantity: 1,
      listing_status: 'Active'
    };
    const ebayBaseline = {
      title: 'Signed Mini Helmet',
      description: '<div>  Hello&nbsp;&amp;\n World! </div>',
      aspects: { 'Player/Athlete': ['Ari Lehman'], 'Autograph Authentication': ['James Spence Authentication (JSA)'] },
      category_id: '32988',
      current_list_price: 65,
      quantity: 1,
      listing_status: 'Active'
    };
    const snap = await makeSnap(outpostBaseline, ebayBaseline);

    // Metadata backfill populates Outpost to match eBay (HTML whitespace, aspect aliases, numeric category_id)
    const outpostBackfilled = {
      ...outpostBaseline,
      description: '<div>Hello & World!</div>',
      aspects: { player: ['Ari Lehman'], authentication: ['JSA'] },
      category_id: 32988
    };
    const res = await compareThreeWay(snap, baseItem, outpostBackfilled, ebayBaseline);
    assert.equal(res.outcome, 'no_changes');
    assert.deepEqual(res.field_summary.push_fields, []);
    assert.deepEqual(res.field_summary.pull_fields, []);
    assert.equal(res.has_converged_fields, true);
    assert.deepEqual(res.field_summary.converged_fields.sort(), ['aspects', 'category_id', 'description']);

    // Symmetric eBay-only move that now matches Outpost also resolves to no_changes
    const snap2 = await makeSnap(
      { ...outpostBaseline, category_id: '27269' },
      { ...ebayBaseline, category_id: '59' }
    );
    const res2 = await compareThreeWay(
      snap2,
      baseItem,
      { ...outpostBaseline, category_id: '27269' },
      { ...ebayBaseline, category_id: '27269' }
    );
    assert.equal(res2.outcome, 'no_changes');
    assert.deepEqual(res2.field_summary.pull_fields, []);
    assert.deepEqual(res2.field_summary.converged_fields, ['category_id']);
  });

  test('mixed pull and push fields on same item are both preserved in field_summary', async () => {
    const outpost = { title: 'Mask', current_list_price: 39, quantity: 1, cert_number: 'C1' };
    const ebay = { title: 'Mask', current_list_price: 39, quantity: 1, cert_number: 'C1' };
    const snap = await makeSnap(outpost, ebay);
    const res = await compareThreeWay(
      snap,
      baseItem,
      { ...outpost, title: 'Mask Local Edit' },
      { ...ebay, quantity: 2 }
    );
    assert.equal(res.outcome, 'pull_available');
    assert.deepEqual(res.field_summary.pull_fields, ['quantity']);
    assert.deepEqual(res.field_summary.push_fields, ['title']);
  });

  test('listing ID change or SKU change invalidates baseline to baseline_missing', async () => {
    const snap = await makeSnap({ title: 'Mask' }, { title: 'Mask' });
    const idChanged = await compareThreeWay(snap, { ...baseItem, ebay_listing_id: '999999999999' }, { title: 'Mask' }, { title: 'Mask', ebay_listing_id: '999999999999' });
    assert.equal(idChanged.outcome, 'baseline_missing');
    assert.match(idChanged.baseline_reason, /Listing ID changed/);

    const skuChanged = await compareThreeWay(snap, { ...baseItem, ebay_inventory_sku: 'OP-NEW-SKU' }, { title: 'Mask' }, { title: 'Mask', ebay_inventory_sku: 'OP-NEW-SKU' });
    assert.equal(skuChanged.outcome, 'baseline_missing');
    assert.match(skuChanged.baseline_reason, /SKU changed/);
  });
});

describe('Date formatting, audit grouping, labels, and diff helpers', () => {
  test('toIsoUtc and formatEasternDateTime format 2026-12-22 02:33:37 as Dec 21, 2026, 9:33 PM EST', () => {
    assert.equal(toIsoUtc('2026-12-22 02:33:37'), '2026-12-22T02:33:37Z');
    const est = formatEasternDateTime('2026-12-22 02:33:37');
    assert.match(est, /Dec 21, 2026, 9:33 PM EST/);
    // Date-only YYYY-MM-DD must not shift back one day
    assert.equal(formatEasternDate('2026-12-21'), 'Dec 21, 2026');
    assert.equal(formatRelativeAge('2026-12-22T02:30:00Z', new Date('2026-12-22T02:35:00Z').getTime()), '5m ago');
  });

  test('groupAuditOperations collapses intent+outcome pairs and flags stuck intent >60s', () => {
    const nowMs = new Date('2026-12-22T02:35:00Z').getTime();
    const records = [
      { id: 'a1', operation_id: 'push_1', phase: 'intent', operation: 'push_to_ebay', result: 'pending', created_at: '2026-12-22T02:33:31Z', changes: [{ field: 'title', before: 'A', after: 'B' }] },
      { id: 'a2', operation_id: 'push_1', phase: 'outcome', operation: 'push_to_ebay', result: 'applied', created_at: '2026-12-22T02:33:37Z', changes: [{ field: 'title', before: 'A', after: 'B' }] },
      { id: 'a3', operation_id: 'push_stuck', phase: 'intent', operation: 'push_to_ebay', result: 'pending', created_at: '2026-12-22T02:32:00Z', changes: [{ field: 'title', before: 'X', after: 'Y' }] },
      { id: 'a4', operation_id: 'push_fresh', phase: 'intent', operation: 'push_to_ebay', result: 'pending', created_at: '2026-12-22T02:34:40Z', changes: [] }
    ];
    const grouped = groupAuditOperations(records, nowMs);
    assert.equal(grouped.length, 3);

    const paired = grouped.find(g => g.operation_id === 'push_1');
    assert.equal(paired.display_result, 'applied');
    assert.equal(paired.needs_attention, false);
    assert.equal(paired.intent_at, '2026-12-22T02:33:31Z');
    assert.equal(paired.outcome_at, '2026-12-22T02:33:37Z');

    const stuck = grouped.find(g => g.operation_id === 'push_stuck');
    assert.equal(stuck.display_result, 'stuck');
    assert.equal(stuck.needs_attention, true);
    assert.equal(stuck.stuck_age_seconds, 180);

    const fresh = grouped.find(g => g.operation_id === 'push_fresh');
    assert.equal(fresh.display_result, 'pending');
    assert.equal(fresh.needs_attention, false);
  });

  test('publish action split covers Publish, Push, and Republish labels', () => {
    assert.equal(getEbayPublishAction({ status: 'Available', ebay_listing_id: null }).label, 'Publish to eBay');
    assert.equal(getEbayPublishAction({ status: 'Listed', listing_status: 'Active', ebay_listing_id: '336679216292' }).label, 'Push to eBay');
    const ended = getEbayPublishAction({ status: 'Unsold', listing_status: 'Ended', ebay_listing_id: '336679216292' });
    assert.equal(ended.label, 'Republish to eBay');
    assert.equal(ended.oldListingId, '336679216292');
  });

  test('description diff helpers strip scripts and summarize plain text lines', () => {
    const srcDoc = buildSandboxedDescriptionSrcDoc('<p>Hello</p><script>alert(1)</script><b onclick="evil()">Bold</b>');
    assert.equal(srcDoc.includes('<script>'), false);
    assert.equal(srcDoc.includes('onclick='), false);
    const summary = summarizeDescriptionDiff('<p>Old line</p>', '<p>New line</p><p>Extra</p>');
    assert.equal(summary.changedLineCount, 3);
    assert.ok(summary.charDelta > 0);
  });
});

describe('Migration 0023 rebuild rehearsal on production-shaped 0022 DB', () => {
  test('rebuilds 0022 tables preserving counts, hashes, triggers, indexes, and foreign keys', () => {
    // Strip the 0023 parts from schema to simulate a pre-0023 database with 0022 tables
    const migration0022Sql = fs.readFileSync(path.join(outpostRoot, 'migrations/0022_sync_audit_and_review_queue.sql'), 'utf8');
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(migration0022Sql);

    // Seed representative 0022 rows
    db.prepare(`INSERT INTO sync_audit (id, operation_id, phase, user_id, item_id, actor, operation, direction, changes_json, result, created_at) VALUES
      ('a1', 'op1', 'intent', 'u1', 'i1', 'jon_ui', 'push_to_ebay', 'outpost_to_ebay', '[]', 'pending', '2026-12-22 02:33:31'),
      ('a2', 'op1', 'outcome', 'u1', 'i1', 'jon_ui', 'push_to_ebay', 'outpost_to_ebay', '[]', 'applied', '2026-12-22 02:33:37'),
      ('a3', 'op2', 'single', 'u1', NULL, 'system_job', 'reconcile', 'read_only', '[]', 'applied', '2026-12-22 02:32:52')`).run();
    db.prepare(`INSERT INTO sync_reconcile_runs (id, user_id, actor, status, total_items, pull_count) VALUES ('rec1', 'u1', 'jon_ui', 'reviewed', 1, 1)`).run();
    db.prepare(`INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, outcome, apply_status) VALUES ('ri1', 'rec1', 'u1', 'i1', 'pull_available', 'pending')`).run();

    const preRows = db.prepare('SELECT operation_id, operation, result, created_at FROM sync_audit ORDER BY id').all();

    // Apply Migration 0023
    db.exec(migration0023Sql);

    const postRows = db.prepare('SELECT operation_id, operation, result, created_at FROM sync_audit ORDER BY id').all();
    assert.deepEqual(postRows, preRows);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sync_reconcile_runs').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sync_reconcile_items').get().c, 1);

    // Foreign key check passes and FK points cleanly at sync_reconcile_runs
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const itemSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sync_reconcile_items'").get().sql;
    assert.match(itemSql, /REFERENCES sync_reconcile_runs\(id\)/);

    // New snake_case operations/outcomes accepted; malformed rejected
    db.prepare(`INSERT INTO sync_audit (id, operation_id, phase, user_id, actor, operation, direction, result) VALUES ('a4', 'op4', 'single', 'u1', 'jon_ui', 'baseline_established', 'local_only', 'applied')`).run();
    assert.throws(() => {
      db.prepare(`INSERT INTO sync_audit (id, operation_id, phase, user_id, actor, operation, direction, result) VALUES ('a5', 'op5', 'single', 'u1', 'jon_ui', 'Bad-Op!', 'local_only', 'applied')`).run();
    });
    db.prepare(`INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, outcome, apply_status) VALUES ('ri2', 'rec1', 'u1', 'i2', 'baseline_missing', 'dismissed')`).run();
    assert.throws(() => {
      db.prepare(`INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, outcome, apply_status) VALUES ('ri3', 'rec1', 'u1', 'i3', 'BAD-OUTCOME', 'pending')`).run();
    });

    // Immutability triggers still abort UPDATE and DELETE
    assert.throws(() => db.prepare("UPDATE sync_audit SET result='failed' WHERE id='a1'").run(), /append-only and immutable/);
    assert.throws(() => db.prepare("DELETE FROM sync_audit WHERE id='a1'").run(), /append-only and immutable/);

    // Verify all 6 sync_audit indexes recreated including unique idempotency
    const idxNames = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sync_audit'").all().map(r => r.name);
    for (const expected of [
      'idx_sync_audit_item_history',
      'idx_sync_audit_global_activity',
      'idx_sync_audit_operation_id',
      'idx_sync_audit_undo_of',
      'idx_sync_audit_actor_op',
      'idx_sync_audit_idempotency'
    ]) {
      assert.ok(idxNames.includes(expected), `Missing index ${expected}`);
    }
  });
});

describe('Baseline establish, dismiss, reconcile, and subset isolation APIs', () => {
  let db;
  let env;
  let cookie;
  let originalFetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    db = createMockD1();
    env = { DB: db, JWT_SECRET, TOKEN_ENCRYPTION_KEY: ENC_KEY, EBAY_ENV: 'sandbox' };
    const token = await createToken({ userId: USER_ID, email: 'jon@techtrekgt.test' }, JWT_SECRET, 3600);
    cookie = `auth_token=${token}`;
    const exp = new Date(Date.now() + 7200000).toISOString();
    db._raw.prepare(`INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, 'jon@techtrekgt.test', 'x:y', 'Jon', 'admin', datetime('now'))`).run(USER_ID);
    db._raw.prepare(`INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes, connected_at) VALUES ('tok-1', ?, ?, ?, ?, ?, ?, datetime('now'))`).run(
      USER_ID, await encryptToken('a', ENC_KEY), await encryptToken('r', ENC_KEY), exp, exp, WRITE_SCOPES
    );
    db._raw.prepare(`INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total) VALUES ('inv-1', ?, 'INV-1', 100)`).run(USER_ID);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('establish baseline, reconcile no_changes, push_available on local edit, dismiss, and stale-token subset isolation', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, min_sell_price, unit_price, true_total_cost, notes, storage_location, quantity, attributes)
      VALUES
        ('item-b1', ?, 'inv-1', 'OP-B1', 'Acuna Braves', 'Listed', 'Active', '336796769215', '426197060011', 'OP-B1', 225, 180, 100, 100, 'orig note', 'BIN-1', 1, '{}'),
        ('item-b2', ?, 'inv-1', 'OP-B2', 'Ari Mask', 'Listed', 'Active', '336679216292', '426196894011', 'OP-B2', 39, 74.94, 30, 30, '', NULL, 1, '{}')
    `).run(USER_ID, USER_ID);

    const ebayState = {
      'OP-B1': {
        inv: { sku: 'OP-B1', condition: 'LIKE_NEW', availability: { shipToLocationAvailability: { quantity: 1 } }, product: { title: 'Ronald Acuna Jr Signed Braves Jersey', description: '<p>Acuna HTML</p>', imageUrls: ['https://i.ebayimg.com/images/g/AC1/s-l1600.jpg'], aspects: { Brand: ['Nike'] } } },
        offer: { offerId: '426197060011', sku: 'OP-B1', status: 'PUBLISHED', availableQuantity: 1, categoryId: '27269', pricingSummary: { price: { value: '225.00', currency: 'USD' } }, listing: { listingId: '336796769215', listingStatus: 'ACTIVE', soldQuantity: 0 } }
      },
      'OP-B2': {
        inv: { sku: 'OP-B2', condition: 'USED_EXCELLENT', availability: { shipToLocationAvailability: { quantity: 1 } }, product: { title: 'Ari Lehman Mask', description: '<p>Mask HTML</p>', imageUrls: ['https://i.ebayimg.com/images/g/MK1/s-l1600.jpg'], aspects: { Brand: ['NECA'] } } },
        offer: { offerId: '426196894011', sku: 'OP-B2', status: 'PUBLISHED', availableQuantity: 1, categoryId: '27269', pricingSummary: { price: { value: '39.00', currency: 'USD' } }, listing: { listingId: '336679216292', listingStatus: 'ACTIVE', soldQuantity: 0 } }
      }
    };

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : {};
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        const target = ebayState[req?.sku];
        if (target?.offer) {
          const nextOffer = { ...target.offer };
          if (offerPatch?.price) {
            nextOffer.pricingSummary = { ...(nextOffer.pricingSummary || {}), price: offerPatch.price };
          }
          if (offerPatch?.availableQuantity !== undefined) {
            nextOffer.availableQuantity = offerPatch.availableQuantity;
          }
          target.offer = nextOffer;
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item?')) {
        return jsonRes({ inventoryItems: Object.values(ebayState).map(s => s.inv) });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        const sku = decodeURIComponent(u.split('sku=')[1].split('&')[0]);
        return jsonRes({ offers: ebayState[sku] ? [ebayState[sku].offer] : [] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        const sku = decodeURIComponent(u.split('/inventory_item/')[1].split('?')[0]);
        return ebayState[sku] ? jsonRes(ebayState[sku].inv) : jsonRes({}, 404);
      }
      if (u.includes('/sell/fulfillment/v1/order')) return jsonRes({ orders: [] });
      return jsonRes({});
    };

    // 1. First Reconcile BEFORE baseline must classify as baseline_missing (never pull_available or silent seed)
    const preRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(preRec.counts.baseline_missing, 2);
    assert.equal(preRec.counts.pull_available, 0);
    assert.equal(db._raw.prepare('SELECT COUNT(*) AS c FROM ebay_sync_snapshots').get().c, 0);

    // 2. Establish baseline for all listed items
    const baseRes = await (await onRequestEstablishBaseline({
      request: makeReq('https://x/api/ebay/reconcile-baseline', { cookie, body: { all: true } }),
      env
    })).json();
    assert.equal(baseRes.established_count, 2);
    const auditBase = db._raw.prepare("SELECT operation, direction, result FROM sync_audit WHERE operation = 'baseline_established'").get();
    assert.equal(auditBase.operation, 'baseline_established');
    assert.equal(auditBase.result, 'applied');

    // 3. Reconcile right after baseline -> BOTH are no_changes despite Acuna title/HTML representation difference
    const postRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(postRec.counts.no_changes, 2);
    assert.equal(postRec.counts.pull_available, 0);
    assert.equal(postRec.counts.push_available, 0);

    // 4. Local Outpost-only edit (notes, storage_location) creates NO push_available
    db._raw.prepare("UPDATE auction_items SET notes = 'new internal note', storage_location = 'BIN-9' WHERE id = 'item-b2'").run();
    const noteRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(noteRec.counts.no_changes, 2);

    // 5. Local edit to shared field (current_list_price) creates push_available naming that field
    db._raw.prepare("UPDATE auction_items SET current_list_price = 49 WHERE id = 'item-b2'").run();
    const pushRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(pushRec.counts.push_available, 1);
    assert.deepEqual(pushRec.groups.push_available[0].field_summary.push_fields, ['current_list_price']);

    // 6. Dismiss advances baseline to current values on both sides and is audited
    const dismissRes = await (await onRequestDismissFields({
      request: makeReq('https://x/api/ebay/reconcile-runs/dismiss', { cookie, body: { run_id: pushRec.run_id, item_id: 'item-b2', fields: ['current_list_price'] } }),
      env
    })).json();
    assert.equal(dismissRes.success, true);
    assert.equal(dismissRes.remaining_outcome, 'no_changes');
    const dismissAudit = db._raw.prepare("SELECT operation FROM sync_audit WHERE operation = 'reconcile_dismissed'").get();
    assert.equal(dismissAudit.operation, 'reconcile_dismissed');

    // 7. Subset isolation: item-b1 pulls quantity 1->2 cleanly; item-b2 fails with stale token; both isolated
    ebayState['OP-B1'].offer.availableQuantity = 2;
    ebayState['OP-B2'].offer.availableQuantity = 3;

    const p1 = await (await syncPreviewPost({ request: makeReq('https://x/api/ebay/sync-preview', { cookie, body: { item_id: 'item-b1', direction: 'pull', selected_fields: ['quantity'] } }), env })).json();
    const p2 = await (await syncPreviewPost({ request: makeReq('https://x/api/ebay/sync-preview', { cookie, body: { item_id: 'item-b2', direction: 'pull', selected_fields: ['quantity'] } }), env })).json();

    // Drift item-b2 before apply so p2 token is stale
    ebayState['OP-B2'].offer.availableQuantity = 4;

    const a1 = await syncApplyPost({ request: makeReq('https://x/api/ebay/sync-apply', { cookie, body: { item_id: 'item-b1', direction: 'pull', selected_fields: ['quantity'], preview_token: p1.preview_token } }), env });
    const a2 = await syncApplyPost({ request: makeReq('https://x/api/ebay/sync-apply', { cookie, body: { item_id: 'item-b2', direction: 'pull', selected_fields: ['quantity'], preview_token: p2.preview_token } }), env });

    assert.equal(a1.status, 200);
    assert.equal(a2.status, 409);
    assert.equal(db._raw.prepare("SELECT quantity FROM auction_items WHERE id='item-b1'").get().quantity, 2);
    assert.equal(db._raw.prepare("SELECT quantity FROM auction_items WHERE id='item-b2'").get().quantity, 1);

    // Pull-undo drift test on item-b1: edit quantity locally -> undo must 409 UNDO_CONFLICT preserving edit
    const a1Body = await a1.json();
    db._raw.prepare("UPDATE auction_items SET quantity = 5 WHERE id = 'item-b1'").run();
    const undoDrift = await syncUndoPost({ request: makeReq('https://x/api/ebay/sync-undo', { cookie, body: { operation_id: a1Body.operation_id, dry_run: true } }), env });
    assert.equal(undoDrift.status, 409);
    assert.equal((await undoDrift.json()).code, 'UNDO_CONFLICT');
    assert.equal(db._raw.prepare("SELECT quantity FROM auction_items WHERE id='item-b1'").get().quantity, 5);

    // Latest run reports stale=true after applied operations and ISO Z timestamps
    const latestRes = await (await onRequestGetLatest({ request: makeReq('https://x/api/ebay/reconcile-runs/latest', { method: 'GET', cookie }), env })).json();
    assert.match(latestRes.run.started_at, /Z$/);
    assert.equal(typeof latestRes.run_age_seconds, 'number');
  });

  test('canonical single-pass fetch, authenticator/aspect/status aliases, ebay_title vs item_name, sync-all baseline advance, and count breakdown', async () => {
    // 1. Alias normalization
    assert.equal(normalizeAuthenticatorForSnapshot('James Spence Authentication (JSA)'), 'JSA');
    assert.equal(normalizeAuthenticatorForSnapshot('Beckett Authentication Services (BAS)'), 'Beckett');
    assert.equal(normalizeAuthenticatorForSnapshot('PSA/DNA Authentication Services'), 'PSA/DNA');
    assert.equal(normalizeAuthenticatorForSnapshot('COJO'), 'COJO');
    assert.equal(normalizeAspectKeyAlias('Player'), 'player/athlete');
    assert.equal(normalizeAspectKeyAlias('Cert #'), 'certification number');
    assert.equal(normalizeListingStatusForSnapshot('Listed'), 'active');
    assert.equal(normalizeListingStatusForSnapshot('PUBLISHED'), 'active');
    assert.equal(normalizeListingStatusForSnapshot('Unsold'), 'ended');

    const aspA = normalizeAspectsForSnapshot({ Player: ['Derek Harper'], 'Autograph Authentication': ['JSA'] });
    const aspB = normalizeAspectsForSnapshot({ 'Player/Athlete': ['Derek Harper'], Authentication: ['James Spence Authentication (JSA)'] });
    assert.deepEqual(aspA, aspB);

    // 2. Seed 2 listed-with-ID + 1 Rosas-like listed-without-ID ($0)
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, min_sell_price, unit_price, true_total_cost, notes, storage_location, quantity, attributes)
      VALUES
        ('item-c1', ?, 'inv-1', 'OP-C1', 'Ari Lehman Internal Long Name Over 80 Chars 1234567890123456789012345678901234567890', 'Listed', 'Active', '336679216292', '426196894011', 'OP-C1', 39, 74.94, 30, 30, '', NULL, 1, '{}'),
        ('item-c2', ?, 'inv-1', 'OP-C2', 'Raul Rosas Glove', 'Listed', 'Active', NULL, NULL, NULL, 0, 0, 0, 0, '', NULL, 1, '{}')
    `).run(USER_ID, USER_ID);

    const ebayState = {
      'OP-C1': {
        inv: { sku: 'OP-C1', condition: 'LIKE_NEW', availability: { shipToLocationAvailability: { quantity: 1 } }, product: { title: 'Ari Lehman Mask Beckett COA', description: '<p>HTML</p>', imageUrls: ['https://i.ebayimg.com/images/g/M1/s-l1600.jpg', 'https://i.ebayimg.com/images/g/M2/s-l1600.jpg'], aspects: { 'Autograph Authentication': ['Beckett Authentication Services (BAS)'] } } },
        offer: { offerId: '426196894011', sku: 'OP-C1', status: 'PUBLISHED', availableQuantity: 1, categoryId: '59', pricingSummary: { price: { value: '39.00', currency: 'USD' } }, listing: { listingId: '336679216292', listingStatus: 'ACTIVE', soldQuantity: 0 } }
      }
    };

    let perItemFetchCount = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : {};
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        const target = ebayState[req?.sku];
        if (target?.offer) {
          const nextOffer = { ...target.offer };
          if (offerPatch?.price) {
            nextOffer.pricingSummary = { ...(nextOffer.pricingSummary || {}), price: offerPatch.price };
          }
          if (offerPatch?.availableQuantity !== undefined) {
            nextOffer.availableQuantity = offerPatch.availableQuantity;
          }
          target.offer = nextOffer;
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item?')) {
        return jsonRes({ inventoryItems: Object.values(ebayState).map(s => s.inv) });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        const sku = decodeURIComponent(u.split('sku=')[1].split('&')[0]);
        return jsonRes({ offers: ebayState[sku] ? [ebayState[sku].offer] : [] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        perItemFetchCount++;
        return jsonRes({}, 500);
      }
      if (u.includes('/sell/fulfillment/v1/order')) return jsonRes({ orders: [] });
      if (u.includes('/sell/analytics/')) return jsonRes({ records: [] });
      return jsonRes({});
    };

    // Establish baseline uses single-pass canonical fetch (0 duplicate /inventory_item/{sku} calls) and seeds ebay_title
    const baseRes = await (await onRequestEstablishBaseline({
      request: makeReq('https://x/api/ebay/reconcile-baseline', { cookie, body: { all: true } }),
      env
    })).json();
    assert.equal(baseRes.established_count, 1);
    assert.equal(baseRes.ebay_title_seeded_count, 1);
    assert.equal(perItemFetchCount, 0, 'Baseline must not re-fetch /inventory_item/{sku}');
    const seededAttrs = JSON.parse(db._raw.prepare("SELECT attributes FROM auction_items WHERE id='item-c1'").get().attributes);
    assert.equal(seededAttrs.ebay_title, 'Ari Lehman Mask Beckett COA');
    const snapRow = db._raw.prepare("SELECT ebay_snapshot_json FROM ebay_sync_snapshots WHERE item_id='item-c1'").get();
    const snapMeta = JSON.parse(snapRow.ebay_snapshot_json)._meta;
    assert.equal(snapMeta.fetch_source, 'sell_inventory_item_and_offer');
    assert.match(snapMeta.fetched_at, /Z$/);

    // Editing internal item_name alone must NOT flag push_available
    db._raw.prepare("UPDATE auction_items SET item_name = 'Completely Different Internal Name' WHERE id='item-c1'").run();
    const nameRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(perItemFetchCount, 0, 'Reconcile must not re-fetch /inventory_item/{sku}');
    assert.equal(nameRec.counts.no_changes, 1);
    assert.equal(nameRec.counts.push_available, 0);

    // Editing ebay_title flags push_available on title
    seededAttrs.ebay_title = 'Ari Lehman Mask Beckett COA Updated';
    db._raw.prepare("UPDATE auction_items SET attributes = ? WHERE id='item-c1'").run(JSON.stringify(seededAttrs));
    const titleRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(titleRec.counts.push_available, 1);
    assert.deepEqual(titleRec.groups.push_available[0].field_summary.push_fields, ['title']);

    // Revert ebay_title -> returns to no_changes
    seededAttrs.ebay_title = 'Ari Lehman Mask Beckett COA';
    db._raw.prepare("UPDATE auction_items SET attributes = ? WHERE id='item-c1'").run(JSON.stringify(seededAttrs));

    // Scheduled pull (sync-all) applies quantity 1->2 AND advances baseline so next Reconcile is no_changes
    ebayState['OP-C1'].offer.availableQuantity = 2;
    const syncAllRes = await syncAllPost({
      request: makeReq('https://x/api/ebay/sync-all', { cookie, body: { manual: true } }),
      env
    });
    assert.equal(syncAllRes.status, 200);
    assert.equal(db._raw.prepare("SELECT quantity FROM auction_items WHERE id='item-c1'").get().quantity, 2);
    const afterPullRec = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(afterPullRec.counts.no_changes, 1);

    // Count breakdown surfaces Rosas-like Listed without eBay ID at $0
    const breakdown = await getListedCountsBreakdown(env.DB, USER_ID);
    assert.equal(breakdown.listed_total, 2);
    assert.equal(breakdown.listed_with_ebay_id, 1);
    assert.equal(breakdown.listed_without_ebay_id, 1);
    assert.equal(breakdown.push_sku_eligible, 1);
    assert.equal(breakdown.excluded_items[0].sku, 'OP-C2');
    assert.match(breakdown.data_warnings[0].message, /OP-C2/);
  });

  test('implicit push preview matches Reconcile diffs and stale zero-diff pending row clears via dismiss', async () => {
    const attrs = {
      ebay_title: 'Test Jersey Title',
      ebay_description: '<div>  Hello&nbsp;World </div>',
      ebay_aspects: { player: ['Derek Harper'], authentication: ['JSA'] },
      category_id: '32988'
    };
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, min_sell_price, unit_price, true_total_cost, quantity, attributes)
      VALUES ('item-p1', ?, 'inv-1', 'OP-PG6L', 'Internal Name', 'Listed', 'Active', '336944967567', '426199999999', 'OP-PG6L', 75, 40, 20, 20, 1, ?)
    `).run(USER_ID, JSON.stringify(attrs));

    const ebayState = {
      'OP-PG6L': {
        inv: {
          sku: 'OP-PG6L',
          condition: 'USED_EXCELLENT',
          availability: { shipToLocationAvailability: { quantity: 1 } },
          product: {
            title: 'Test Jersey Title',
            description: '<div>Hello World</div>',
            imageUrls: ['https://i.ebayimg.com/images/g/P1/s-l1600.jpg'],
            aspects: {
              'Player/Athlete': ['Derek Harper'],
              'Autograph Authentication': ['James Spence Authentication (JSA)']
            }
          }
        },
        offer: {
          offerId: '426199999999',
          sku: 'OP-PG6L',
          status: 'PUBLISHED',
          availableQuantity: 1,
          categoryId: '32988',
          listingDescription: '<div>Hello World</div>',
          pricingSummary: { price: { value: '75.00', currency: 'USD' } },
          listing: { listingId: '336944967567', listingStatus: 'ACTIVE', soldQuantity: 0 }
        }
      }
    };

    const putCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        putCalls.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
        if (u.includes('/inventory_item/')) {
          ebayState['OP-PG6L'].inv = { ...ebayState['OP-PG6L'].inv, ...JSON.parse(init.body), sku: 'OP-PG6L' };
        } else if (u.includes('/offer/')) {
          ebayState['OP-PG6L'].offer = { ...ebayState['OP-PG6L'].offer, ...JSON.parse(init.body), offerId: '426199999999', listing: ebayState['OP-PG6L'].offer.listing };
        }
        return jsonRes(null, 204);
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : {};
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        const target = ebayState[req?.sku];
        if (target?.offer) {
          const nextOffer = { ...target.offer };
          if (offerPatch?.price) {
            nextOffer.pricingSummary = { ...(nextOffer.pricingSummary || {}), price: offerPatch.price };
          }
          if (offerPatch?.availableQuantity !== undefined) {
            nextOffer.availableQuantity = offerPatch.availableQuantity;
          }
          target.offer = nextOffer;
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item?')) {
        return jsonRes({ inventoryItems: [ebayState['OP-PG6L'].inv] });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return jsonRes({ offers: [ebayState['OP-PG6L'].offer] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        return jsonRes(ebayState['OP-PG6L'].inv);
      }
      if (u.includes('/sell/fulfillment/v1/order')) return jsonRes({ orders: [] });
      return jsonRes({});
    };

    // 1. Seed a stale baseline where Outpost had empty description/category_id (simulating pre-backfill baseline)
    await onRequestEstablishBaseline({
      request: makeReq('https://x/api/ebay/reconcile-baseline', { cookie, body: { item_id: 'item-p1' } }),
      env
    });
    const staleSnap = db._raw.prepare("SELECT outpost_snapshot_json, outpost_field_hashes_json FROM ebay_sync_snapshots WHERE item_id='item-p1'").get();
    const obSnap = JSON.parse(staleSnap.outpost_snapshot_json);
    const obHashes = JSON.parse(staleSnap.outpost_field_hashes_json);
    obSnap.description = '';
    obSnap.category_id = null;
    obHashes.description = 'deadbeef-stale-desc';
    obHashes.category_id = 'deadbeef-stale-cat';
    db._raw.prepare("UPDATE ebay_sync_snapshots SET outpost_snapshot_json = ?, outpost_field_hashes_json = ? WHERE item_id = 'item-p1'")
      .run(JSON.stringify(obSnap), JSON.stringify(obHashes));

    // 2. Reconcile now detects convergence (no false push_available!)
    const recClean = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(recClean.counts.no_changes, 1);
    assert.equal(recClean.counts.push_available, 0);

    // 3. Implicit push preview (no patch) also reports 0 changed fields after normalization
    const previewZero = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', { cookie, body: { item_id: 'item-p1', direction: 'push' } }),
      env
    })).json();
    assert.equal(previewZero.changed_fields.length, 0);
    assert.equal(previewZero.selected_fields_default.length, 0);
    assert.equal(previewZero.no_changes, true);
    assert.equal(previewZero.proposed_patch, null);

    // 4. Simulate a pre-fix stale pending push_available row in sync_reconcile_items and clear it via dismiss
    db._raw.prepare(`
      INSERT INTO sync_reconcile_runs (id, user_id, actor, status, total_items, push_count, no_changes_count)
      VALUES ('rec-stale-1', ?, 'jon_ui', 'reviewed', 1, 1, 0)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, sku_snapshot, title_snapshot, ebay_listing_id, outcome, field_summary_json, apply_status)
      VALUES ('ri-stale-1', 'rec-stale-1', ?, 'item-p1', 'OP-PG6L', 'Internal Name', '336944967567', 'push_available', '{"push_fields":["description","category_id"],"pull_fields":[],"conflict_fields":[]}', 'pending')
    `).run(USER_ID);

    const cleared = await (await onRequestDismissFields({
      request: makeReq('https://x/api/ebay/reconcile-runs/dismiss', { cookie, body: { run_id: 'rec-stale-1', item_id: 'item-p1' } }),
      env
    })).json();
    assert.equal(cleared.success, true);
    assert.equal(cleared.no_changes, true);

    const afterItem = db._raw.prepare("SELECT outcome, apply_status FROM sync_reconcile_items WHERE id = 'ri-stale-1'").get();
    assert.equal(afterItem.outcome, 'no_changes');
    assert.equal(afterItem.apply_status, 'no_changes');
    const afterRun = db._raw.prepare("SELECT push_count, no_changes_count, status FROM sync_reconcile_runs WHERE id = 'rec-stale-1'").get();
    assert.equal(afterRun.push_count, 0);
    assert.equal(afterRun.no_changes_count, 1);
    assert.equal(afterRun.status, 'completed');

    // 5. Real local Outpost edit now surfaces in BOTH Reconcile AND implicit push preview, and applies cleanly
    const editedAttrs = { ...attrs, ebay_description: '<div>Updated Real Description</div>' };
    db._raw.prepare("UPDATE auction_items SET attributes = ? WHERE id = 'item-p1'").run(JSON.stringify(editedAttrs));

    const recReal = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(recReal.counts.push_available, 1);
    assert.deepEqual(recReal.groups.push_available[0].field_summary.push_fields, ['description']);

    const previewReal = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', { cookie, body: { item_id: 'item-p1', direction: 'push' } }),
      env
    })).json();
    assert.deepEqual(previewReal.changed_fields.map(f => f.field), ['description']);
    assert.deepEqual(previewReal.selected_fields_default, ['description']);
    assert.equal(previewReal.proposed_patch.description, '<div>Updated Real Description</div>');

    const applyRes = await syncApplyPost({
      request: makeReq('https://x/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-p1',
          direction: 'push',
          preview_token: previewReal.preview_token,
          selected_fields: previewReal.selected_fields_default,
          patch: previewReal.proposed_patch
        }
      }),
      env
    });
    assert.equal(applyRes.status, 200);
    assert.ok(putCalls.length >= 1, 'Expected live eBay PUT for real description change');
    assert.equal(ebayState['OP-PG6L'].offer.listingDescription, '<div>Updated Real Description</div>');
  });

  test('push -> re-reconcile convergence: partial apply supersedes queue row, eBay read-back normalization, explicit patch D1 sync, empty image_urls, COJO alias, missing condition, and derived aspects', async () => {
    const attrs = {
      ebay_title: 'Bill Ranford Signed Puck COJO',
      ebay_description: '<div><p>Original puck details.</p></div>',
      ebay_aspects: {
        'Player/Athlete': ['Bill Ranford'],
        'Autograph Authentication': ['COJO']
      },
      category_id: '27269',
      image_urls: []
    };
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, sku, item_name, status, listing_status,
        ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price,
        min_sell_price, unit_price, true_total_cost, quantity,
        item_condition, authenticator, image_url, attributes
      ) VALUES (
        'item-conv-1', ?, 'inv-1', 'OP-CONV-1', 'Internal Puck Name', 'Listed', 'Active',
        '336816268836', '426253881011', 'OP-CONV-1', 27.99,
        15, 10, 10, 1,
        NULL, 'COJO', 'https://i.ebayimg.com/images/g/CONV1/s-l1600.jpg', ?
      )
    `).run(USER_ID, JSON.stringify(attrs));

    const ebayState = {
      'OP-CONV-1': {
        inv: {
          sku: 'OP-CONV-1',
          availability: { shipToLocationAvailability: { quantity: 1 } },
          product: {
            title: 'Bill Ranford Signed Puck COJO',
            description: '<div><p>Original puck details.</p></div>',
            imageUrls: ['https://i.ebayimg.com/images/g/CONV1/s-l500.jpg?set_id=880000500F'],
            aspects: {
              'Player/Athlete': ['Bill Ranford'],
              'Autograph Authentication': ['COJO Sport Collectables']
            }
          }
        },
        offer: {
          offerId: '426253881011',
          sku: 'OP-CONV-1',
          status: 'PUBLISHED',
          availableQuantity: 1,
          categoryId: '27269',
          listingDescription: '<div><p>Original puck details.</p></div>',
          pricingSummary: { price: { value: '27.99', currency: 'USD' } },
          listing: { listingId: '336816268836', listingStatus: 'ACTIVE', soldQuantity: 0 }
        }
      }
    };

    let rewriteDescriptionOnPut = false;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        const body = init.body ? JSON.parse(init.body) : null;
        if (u.includes('/inventory_item/')) {
          const nextInv = { ...ebayState['OP-CONV-1'].inv, ...body, sku: 'OP-CONV-1' };
          if (rewriteDescriptionOnPut && nextInv.product?.description) {
            nextInv.product = {
              ...nextInv.product,
              description: nextInv.product.description.replace('<p>', '<p>  ').replace('&', '&amp;') + '\n'
            };
          }
          ebayState['OP-CONV-1'].inv = nextInv;
        } else if (u.includes('/offer/')) {
          const nextOffer = { ...ebayState['OP-CONV-1'].offer, ...body, offerId: '426253881011', listing: ebayState['OP-CONV-1'].offer.listing };
          if (rewriteDescriptionOnPut && nextOffer.listingDescription) {
            nextOffer.listingDescription = nextOffer.listingDescription.replace('<p>', '<p>  ').replace('&', '&amp;') + '\n';
          }
          ebayState['OP-CONV-1'].offer = nextOffer;
        }
        return jsonRes(null, 204);
      }
      if (u.includes('/sell/inventory/v1/bulk_update_price_quantity') && method === 'POST') {
        const body = typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : {};
        const req = body?.requests?.[0];
        const offerPatch = req?.offers?.[0];
        const target = ebayState[req?.sku];
        if (target?.offer) {
          const nextOffer = { ...target.offer };
          if (offerPatch?.price) {
            nextOffer.pricingSummary = { ...(nextOffer.pricingSummary || {}), price: offerPatch.price };
          }
          if (offerPatch?.availableQuantity !== undefined) {
            nextOffer.availableQuantity = offerPatch.availableQuantity;
          }
          target.offer = nextOffer;
        }
        return jsonRes({ responses: [{ statusCode: 200, sku: req?.sku, offerId: offerPatch?.offerId }] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item?')) {
        return jsonRes({ inventoryItems: [ebayState['OP-CONV-1'].inv] });
      }
      if (u.includes('/sell/inventory/v1/offer?sku=')) {
        return jsonRes({ offers: [ebayState['OP-CONV-1'].offer] });
      }
      if (u.includes('/sell/inventory/v1/inventory_item/')) {
        return jsonRes(ebayState['OP-CONV-1'].inv);
      }
      if (u.includes('/sell/fulfillment/v1/order')) return jsonRes({ orders: [] });
      return jsonRes({});
    };

    // Establish baseline (should treat COJO vs COJO Sport Collectables, empty image_urls vs item.image_url, and missing inv.condition cleanly)
    const baseRes = await (await onRequestEstablishBaseline({
      request: makeReq('https://x/api/ebay/reconcile-baseline', { cookie, body: { item_id: 'item-conv-1' } }),
      env
    })).json();
    assert.equal(baseRes.established_count, 1);

    // 1. Edit price, title, description locally -> Reconcile #1 flags ONLY those 3 fields
    const editedAttrs = {
      ...attrs,
      ebay_title: 'Bill Ranford Signed Puck COJO Updated',
      ebay_description: '<div><p>Updated details & COA info.</p></div>'
    };
    db._raw.prepare('UPDATE auction_items SET current_list_price = 34.02, attributes = ? WHERE id = ?')
      .run(JSON.stringify(editedAttrs), 'item-conv-1');

    const rec1 = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(rec1.counts.push_available, 1);
    assert.equal(rec1.counts.conflict, 0);
    assert.deepEqual(
      rec1.groups.push_available[0].field_summary.push_fields.sort(),
      ['current_list_price', 'description', 'title']
    );

    // 2. Partial push of current_list_price -> latest run row immediately drops price and stays pending
    const pricePrev = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-conv-1', direction: 'push', selected_fields: ['current_list_price'] }
      }),
      env
    })).json();
    const priceApply = await syncApplyPost({
      request: makeReq('https://x/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-conv-1',
          direction: 'push',
          selected_fields: ['current_list_price'],
          preview_token: pricePrev.preview_token
        }
      }),
      env
    });
    assert.equal(priceApply.status, 200);

    const latestAfterPartial = await (await onRequestGetLatest({
      request: makeReq('https://x/api/ebay/reconcile-runs/latest', { method: 'GET', cookie }),
      env
    })).json();
    assert.equal(latestAfterPartial.counts.push_available, 1);
    assert.equal(latestAfterPartial.groups.push_available[0].apply_status, 'pending');
    assert.deepEqual(
      latestAfterPartial.groups.push_available[0].field_summary.push_fields.sort(),
      ['description', 'title']
    );

    const rec2 = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(rec2.counts.push_available, 1);
    assert.deepEqual(
      rec2.groups.push_available[0].field_summary.push_fields.sort(),
      ['description', 'title']
    );

    // 3. Push title + description while eBay normalizes HTML whitespace/entities on read-back
    rewriteDescriptionOnPut = true;
    const tdPrev = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-conv-1', direction: 'push', selected_fields: ['title', 'description'] }
      }),
      env
    })).json();
    const tdApply = await syncApplyPost({
      request: makeReq('https://x/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-conv-1',
          direction: 'push',
          selected_fields: ['title', 'description'],
          preview_token: tdPrev.preview_token
        }
      }),
      env
    });
    assert.equal(tdApply.status, 200);

    const latestAfterAll = await (await onRequestGetLatest({
      request: makeReq('https://x/api/ebay/reconcile-runs/latest', { method: 'GET', cookie }),
      env
    })).json();
    assert.equal(latestAfterAll.counts.push_available, 0);
    assert.equal(latestAfterAll.counts.no_changes, 1);
    assert.equal(latestAfterAll.run.status, 'completed');

    const rec3 = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(rec3.counts.no_changes, 1);
    assert.equal(rec3.counts.push_available, 0);
    assert.equal(rec3.counts.pull_available, 0);
    assert.equal(rec3.counts.conflict, 0);

    // 4. Explicit-patch push updates D1 attributes.ebay_title and attributes.ebay_description and converges
    const patchPayload = {
      title: 'Bill Ranford Signed Puck Explicit Patch',
      description: '<div><p>Explicit patch description & details.</p></div>'
    };
    const epPrev = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-conv-1', direction: 'push', selected_fields: ['title', 'description'], patch: patchPayload }
      }),
      env
    })).json();
    const epApply = await syncApplyPost({
      request: makeReq('https://x/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-conv-1',
          direction: 'push',
          selected_fields: ['title', 'description'],
          patch: patchPayload,
          preview_token: epPrev.preview_token
        }
      }),
      env
    });
    assert.equal(epApply.status, 200);
    const savedAttrs = JSON.parse(db._raw.prepare('SELECT attributes FROM auction_items WHERE id = ?').get('item-conv-1').attributes);
    assert.equal(savedAttrs.ebay_title, patchPayload.title);
    assert.equal(savedAttrs.ebay_description, patchPayload.description);

    const rec4 = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(rec4.counts.no_changes, 1);
    assert.equal(rec4.counts.push_available, 0);

    // 5. Aspects push updating Autograph Authentication keeps derived authenticator converged
    const aspPatch = {
      aspects: {
        'Player/Athlete': ['Bill Ranford'],
        'Autograph Authentication': ['COJO Sports Collectibles']
      }
    };
    const aspPrev = await (await syncPreviewPost({
      request: makeReq('https://x/api/ebay/sync-preview', {
        cookie,
        body: { item_id: 'item-conv-1', direction: 'push', selected_fields: ['aspects'], patch: aspPatch }
      }),
      env
    })).json();
    const aspApply = await syncApplyPost({
      request: makeReq('https://x/api/ebay/sync-apply', {
        cookie,
        body: {
          item_id: 'item-conv-1',
          direction: 'push',
          selected_fields: ['aspects'],
          patch: aspPatch,
          preview_token: aspPrev.preview_token
        }
      }),
      env
    });
    assert.equal(aspApply.status, 200);

    const rec5 = await (await reconcileInventoryPost({
      request: makeReq('https://x/api/ebay/reconcile-inventory', { cookie }),
      env
    })).json();
    assert.equal(rec5.counts.no_changes, 1);
    assert.equal(rec5.counts.push_available, 0);
    assert.equal(rec5.counts.conflict, 0);

    // 6. Zero em dashes across modified source and test files
    for (const rel of [
      'functions/utils/syncSnapshot.js',
      'functions/utils/syncPreview.js',
      'functions/api/ebay/reconcile-inventory.js',
      'functions/api/ebay/sync-apply.js',
      'src/components/sync/ReconcileQueueModal.jsx',
      'tests/sync-snapshots-and-ui.test.js'
    ]) {
      const content = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `Found em dash in ${rel}`);
    }
  });
});
