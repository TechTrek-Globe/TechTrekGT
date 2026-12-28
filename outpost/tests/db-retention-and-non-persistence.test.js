import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  D1_FREE_TIER_LIMIT_BYTES,
  buildDbHealthPayload,
  getDbHealthStats,
  pruneDatabaseRetention
} from '../functions/utils/dbRetention.js';
import {
  compactReconcileDiffPayload,
  executeReconcileInventory
} from '../functions/api/ebay/reconcile-inventory.js';
import {
  evaluateConditionDescriptionNonPersistence,
  compareThreeWay,
  buildSideSnapshot,
  buildEstablishBaselineStatement,
  buildAdvanceBaselineStatement
} from '../functions/utils/syncSnapshot.js';
import { buildPushPreview } from '../functions/utils/syncPreview.js';
import { evaluateAttentionRules, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

function createSqliteD1(initialSizeBytes = 100_000_000) {
  const raw = new DatabaseSync(':memory:');
  raw.exec(financeSchema);
  raw.exec(auctionSchema);
  let sizeBytes = initialSizeBytes;

  function makeStmt(sql, bound = []) {
    return {
      bind(...params) {
        return makeStmt(sql, params);
      },
      async first() {
        return raw.prepare(sql).get(...bound) || null;
      },
      async all() {
        const results = raw.prepare(sql).all(...bound);
        return { results, meta: { size_after: sizeBytes, changes: 0 } };
      },
      async run() {
        const info = raw.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0), size_after: sizeBytes } };
      }
    };
  }

  return {
    _raw: raw,
    setSizeBytes(n) { sizeBytes = n; },
    prepare(sql) {
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

describe('Defect 1: DB retention pruning, diff compaction, and DB health visibility', () => {
  test('buildDbHealthPayload computes status thresholds and headroom accurately', () => {
    const okHealth = buildDbHealthPayload({ sizeBytes: 50_000_000 });
    assert.equal(okHealth.status, 'ok');
    assert.equal(okHealth.usage_pct, 10);
    assert.equal(okHealth.headroom_bytes, D1_FREE_TIER_LIMIT_BYTES - 50_000_000);

    const warnHealth = buildDbHealthPayload({ sizeBytes: 360_000_000 });
    assert.equal(warnHealth.status, 'warning');
    assert.equal(warnHealth.usage_pct, 72);
    assert.ok(warnHealth.warning_message.includes('Approaching storage limit'));

    const critHealth = buildDbHealthPayload({ sizeBytes: 450_000_000 });
    assert.equal(critHealth.status, 'critical');
    assert.equal(critHealth.usage_pct, 90);
    assert.ok(critHealth.warning_message.includes('Run retention prune immediately'));
  });

  test('pruneDatabaseRetention keeps recent/owner/audit/snapshot data and prunes expired operational rows', async () => {
    const db = createSqliteD1(200_000_000);
    const raw = db._raw;
    const nowMs = Date.parse('2026-12-28T00:00:00Z');
    const userId = 'usr-ret-1';

    raw.prepare("INSERT INTO users (id, email, password_hash, name) VALUES (?, 'ret@test.local', 'h', 'Ret')").run(userId);
    raw.prepare("INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-1', ?, 'INV-1')").run(userId);
    raw.prepare("INSERT INTO auction_items (id, user_id, invoice_id, item_name, unit_price, true_total_cost) VALUES ('item-1', ?, 'inv-1', 'Keep Me', 10, 10)").run(userId);
    raw.prepare("INSERT INTO auction_sales (id, user_id, item_id, sale_date, platform, gross_sale_price, net_proceeds, net_profit) VALUES ('sale-1', ?, 'item-1', '2026-01-01', 'eBay', 50, 40, 30)").run(userId);
    raw.prepare(`
      INSERT INTO sync_audit (id, operation_id, phase, user_id, item_id, actor, operation, direction, result, created_at)
      VALUES ('aud-old', 'op-1', 'single', ?, 'item-1', 'jon_ui', 'local_edit', 'local_only', 'applied', '2025-01-01 00:00:00')
    `).run(userId);
    raw.prepare(`
      INSERT INTO ebay_sync_snapshots (id, user_id, item_id, outpost_hash, ebay_hash, created_at, updated_at)
      VALUES ('snap-old', ?, 'item-1', 'oh', 'eh', '2025-01-01 00:00:00', '2025-01-01 00:00:00')
    `).run(userId);

    // Seed 12 reconcile runs: 11 old (>10d) + 1 fresh; always keeps latest 10 runs, strips diff_json beyond latest 5
    for (let i = 0; i < 12; i++) {
      const day = String(1 + i).padStart(2, '0');
      const started = i < 11 ? `2026-12-${day} 00:00:00` : '2026-12-27 23:00:00';
      raw.prepare(`
        INSERT INTO sync_reconcile_runs (id, user_id, actor, status, total_items, started_at, completed_at, updated_at)
        VALUES (?, ?, 'system_job', 'reviewed', 1, ?, ?, ?)
      `).run(`rec_${i}`, userId, started, started, started);
      raw.prepare(`
        INSERT INTO sync_reconcile_items (id, run_id, user_id, item_id, outcome, diff_json, apply_status, updated_at)
        VALUES (?, ?, ?, 'item-1', 'no_changes', '{"big":"payload"}', 'no_changes', ?)
      `).run(`reci_${i}`, `rec_${i}`, userId, started);
    }

    // Seed webhook_events: old processed deletion (prune 7d), recent processed deletion (keep), old failed (keep <30d), very old failed (prune >30d)
    raw.prepare(`
      INSERT INTO webhook_events (id, provider, delivery_id, topic, verification_status, processing_outcome, http_status, payload_sha256, received_at)
      VALUES
        ('w1', 'ebay', 'd1', 'MARKETPLACE_ACCOUNT_DELETION', 'verified', 'processed', 200, 'h1', '2026-12-19 00:00:00'),
        ('w2', 'ebay', 'd2', 'MARKETPLACE_ACCOUNT_DELETION', 'verified', 'processed', 200, 'h2', '2026-12-26 00:00:00'),
        ('w3', 'ebay', 'd3', 'MARKETPLACE_ACCOUNT_DELETION', 'rejected_signature', 'rejected', 401, 'h3', '2026-12-10 00:00:00'),
        ('w4', 'ebay', 'd4', 'MARKETPLACE_ACCOUNT_DELETION', 'rejected_signature', 'rejected', 401, 'h4', '2026-11-01 00:00:00')
    `).run();

    // Seed legacy ebay_webhook_events
    raw.prepare(`
      INSERT INTO ebay_webhook_events (id, event_type, raw_payload, processed, received_at)
      VALUES
        ('lw1', 'MARKETPLACE_ACCOUNT_DELETION', '{}', 1, '2026-12-19 00:00:00'),
        ('lw2', 'MARKETPLACE_ACCOUNT_DELETION', '{}', 1, '2026-12-26 00:00:00'),
        ('lw3', 'ITEM_SOLD', '{}', 1, '2026-12-10 00:00:00'),
        ('lw4', 'ITEM_SOLD', '{}', 1, '2026-11-01 00:00:00')
    `).run();

    // Seed outpost_sync_history & detection_runs (ISO format)
    raw.prepare(`
      INSERT INTO outpost_sync_history (id, user_id, sync_type, status, started_at, completed_at)
      VALUES
        ('sh-old', ?, 'ebay', 'success', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:01.000Z'),
        ('sh-new', ?, 'ebay', 'success', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:01.000Z')
    `).run(userId, userId);
    raw.prepare(`
      INSERT INTO detection_runs (run_id, user_id, trigger, started_at)
      VALUES
        ('dr-old', ?, 'nightly', '2026-11-01T00:00:00.000Z'),
        ('dr-new', ?, 'nightly', '2026-12-20T00:00:00.000Z')
    `).run(userId, userId);

    // Seed attention_items: old open (KEEP!), old snoozed (KEEP!), old resolved (PRUNE >90d), recent resolved (KEEP)
    raw.prepare(`
      INSERT INTO attention_items (id, user_id, rule, severity, fingerprint, title, status, resolved_at, updated_at, last_seen_at)
      VALUES
        ('a-open', ?, 'aging_listed_90d', 'info', 'fp1', 'Open old', 'open', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
        ('a-snooze', ?, 'aging_listed_90d', 'info', 'fp2', 'Snooze old', 'snoozed', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
        ('a-res-old', ?, 'aging_listed_90d', 'info', 'fp3', 'Resolved old', 'resolved', '2026-08-01 00:00:00', '2026-08-01 00:00:00', '2026-08-01 00:00:00'),
        ('a-res-new', ?, 'aging_listed_90d', 'info', 'fp4', 'Resolved new', 'resolved', '2026-11-15 00:00:00', '2026-11-15 00:00:00', '2026-11-15 00:00:00')
    `).run(userId, userId, userId, userId);

    const res = await pruneDatabaseRetention(db, { nowMs });
    assert.equal(res.ok, true);
    assert.equal(res.pruned.sync_reconcile_runs, 2);
    assert.equal(res.pruned.sync_reconcile_items, 2);
    assert.equal(res.pruned.sync_reconcile_diffs_stripped, 5);
    assert.equal(res.pruned.webhook_events_deletion, 1);
    assert.equal(res.pruned.webhook_events_other, 1);
    assert.equal(res.pruned.ebay_webhook_events_deletion, 1);
    assert.equal(res.pruned.ebay_webhook_events_other, 1);
    assert.equal(res.pruned.outpost_sync_history, 1);
    assert.equal(res.pruned.detection_runs, 1);
    assert.equal(res.pruned.attention_items_closed, 1);

    // Owner/immutable/baseline data untouched
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM auction_items').get().c, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM auction_sales').get().c, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM auction_invoices').get().c, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM sync_audit').get().c, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM ebay_sync_snapshots').get().c, 1);
    assert.equal(raw.prepare("SELECT COUNT(*) AS c FROM attention_items WHERE status IN ('open','snoozed')").get().c, 2);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM sync_reconcile_runs').get().c, 10);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM sync_reconcile_items WHERE diff_json IS NOT NULL').get().c, 5);

    const health = await getDbHealthStats(db);
    assert.equal(health.status, 'ok');
    assert.equal(health.database_size_bytes, 200_000_000);
    assert.ok(health.tables.some(t => t.table === 'sync_reconcile_items'));
    assert.ok(health.tables.some(t => t.table === 'auction_items' && t.row_count === 1));
  });

  test('compactReconcileDiffPayload strips duplicated fields/HTML while preserving cert_number/authenticator', () => {
    const bigHtml = '<div>' + 'x'.repeat(20_000) + '</div>';
    const compacted = compactReconcileDiffPayload({
      outcome: 'no_changes',
      field_summary: { pull_fields: [], push_fields: [], conflict_fields: [] },
      fields: [{ field: 'description', outpost_value: bigHtml, ebay_value: bigHtml }],
      unchanged_fields: [{ field: 'description', outpost_value: bigHtml, ebay_value: bigHtml }],
      three_way_fields: [
        { field: 'description', outcome: 'no_changes', outpost_value: bigHtml, ebay_value: bigHtml },
        { field: 'cert_number', outcome: 'conflict', outpost_value: 'CS95525', ebay_value: 'CS95526' },
        { field: 'authenticator', outcome: 'no_changes', outpost_value: 'JSA', ebay_value: 'JSA' }
      ],
      changed_fields: [
        { field: 'description', label: 'Description', ownership: 'shared', changed: true, default_selected: true, conflict: false, outpost_value: bigHtml, ebay_value: '' }
      ]
    });

    assert.equal('fields' in compacted, false);
    assert.equal('unchanged_fields' in compacted, false);
    const json = JSON.stringify(compacted);
    assert.ok(json.length < 2000, `expected compact JSON < 2000 bytes, got ${json.length}`);
    const cert = compacted.three_way_fields.find(f => f.field === 'cert_number');
    assert.equal(cert.outpost_value, 'CS95525');
    assert.equal(cert.ebay_value, 'CS95526');
    const desc = compacted.three_way_fields.find(f => f.field === 'description');
    assert.equal(desc.outpost_value, undefined);
    assert.equal(desc.outpost_len, bigHtml.length);
  });
});

describe('Defect 2: Known condition_description non-persistence classification and persistence', () => {
  test('Coldplay scenario (no condition enum + EBAY_WRITE_NOT_PERSISTED) classifies as known_non_persistence, not conflict or safe addition', async () => {
    const db = createSqliteD1();
    const raw = db._raw;
    const userId = 'usr-coldplay';
    const itemId = 'item-dcc4526e-a5d7-46a8-b776-a8c70ddff6eb';

    raw.prepare("INSERT INTO users (id, email, password_hash, name) VALUES (?, 'cp@test.local', 'h', 'CP')").run(userId);
    raw.prepare("INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-cp', ?, 'INV-CP')").run(userId);
    raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, sku, item_name, status, listing_status, ebay_listing_id, ebay_offer_id, ebay_inventory_sku, current_list_price, quantity, item_condition, condition_notes, unit_price, true_total_cost, attributes)
      VALUES (?, ?, 'inv-cp', 'OP-261116-MGUP', 'Coldplay Signed Framed CD Insert Display', 'Listed', 'Active', '336925296206', '426254966011', 'OP-261116-MGUP', 68.95, 1, 'Like New', 'Custom framed display featuring a signed CD insert.', 10, 10, ?)
    `).run(itemId, userId, JSON.stringify({
      category_id: '108857',
      ebay_title: 'Coldplay Signed Moon Music Framed CD Insert Display',
      ebay_description: '<p>Signed Coldplay display.</p>',
      ebay_aspects: { Artist: ['Coldplay'] }
    }));

    const item = raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(itemId);
    const outpostState = {
      title: 'Coldplay Signed Moon Music Framed CD Insert Display',
      description: '<p>Signed Coldplay display.</p>',
      condition_description: 'Custom framed display featuring a signed CD insert.',
      aspects: { Artist: ['Coldplay'] },
      category_id: '108857',
      condition: 'LIKE_NEW',
      current_list_price: 68.95,
      quantity: 1,
      image_urls: [],
      listing_status: 'Active',
      cert_number: null,
      authenticator: null
    };
    const ebayState = {
      ...outpostState,
      condition_description: '',
      condition: null
    };

    // Establish baseline with Coldplay values
    const baseStmt = await buildEstablishBaselineStatement(db, userId, item, outpostState, ebayState, 'base_1');
    await baseStmt.run();

    // Seed verified EBAY_WRITE_NOT_PERSISTED audit row
    raw.prepare(`
      INSERT INTO sync_audit (id, operation_id, phase, user_id, item_id, actor, operation, direction, result, ebay_error_json)
      VALUES ('aud-np-1', 'push_1', 'outcome', ?, ?, 'jon_ui', 'push_to_ebay', 'outpost_to_ebay', 'partial', ?)
    `).run(userId, itemId, JSON.stringify({
      code: 'EBAY_WRITE_NOT_PERSISTED',
      unpersisted_fields: [{
        field: 'condition_description',
        proposed: 'Custom framed display featuring a signed CD insert.',
        read_back: ''
      }]
    }));

    // 1. Implicit push preview: known non-persistence, NOT changed, NOT default_selected, NOT safe addition
    const liveInventory = {
      sku: 'OP-261116-MGUP',
      condition: null,
      conditionDescription: '',
      product: {
        title: outpostState.title,
        description: outpostState.description,
        aspects: outpostState.aspects,
        imageUrls: []
      },
      availability: { shipToLocationAvailability: { quantity: 1 } }
    };
    const liveOffer = {
      offerId: '426254966011',
      sku: 'OP-261116-MGUP',
      categoryId: '108857',
      status: 'PUBLISHED',
      availableQuantity: 1,
      listingDescription: outpostState.description,
      pricingSummary: { price: { currency: 'USD', value: '68.95' } },
      listing: { listingId: '336925296206', listingStatus: 'ACTIVE', soldQuantity: 0 }
    };

    const preview = await buildPushPreview({
      env: { DB: db, JWT_SECRET: 'test-secret-coldplay-np-1234567890' },
      userId,
      actor: 'jon_ui',
      item,
      liveInventory,
      liveOffer,
      patch: {}
    });
    const cdField = preview.fields.find(f => f.field === 'condition_description');
    assert.ok(cdField);
    assert.equal(cdField.changed, false);
    assert.equal(cdField.default_selected, false);
    assert.equal(cdField.meta.known_non_persistence, true);
    assert.equal(preview.classification.known_non_persistence.length, 1);
    assert.equal(preview.classification.safe_additions.some(s => s.field === 'condition_description'), false);

    // 2. Full executeReconcileInventory produces no_changes and compact diff_json
    const recRes = await executeReconcileInventory(
      { DB: db, JWT_SECRET: 'test-secret-coldplay-np-1234567890' },
      userId,
      {
        actor: 'muse_api',
        accessToken: 'mock-tok',
        preloadedOrders: [],
        preloadedCanonical: {
          fetchedAt: '2026-12-28T00:00:00Z',
          stats: { subrequests: 0 },
          rawByListingId: new Map([['336925296206', { liveInventory, liveOffer, activeListing: null, fetchSource: 'sell_inventory_item_and_offer' }]]),
          rawBySku: new Map()
        }
      }
    );
    assert.equal(recRes.httpStatus, 200);
    assert.equal(recRes.body.counts.no_changes, 1);
    assert.equal(recRes.body.counts.conflict, 0);
    assert.equal(recRes.body.groups.no_changes[0].field_summary.classification.known_non_persistence.length, 1);
    const storedDiff = raw.prepare('SELECT diff_json FROM sync_reconcile_items LIMIT 1').get().diff_json;
    assert.equal('unchanged_fields' in JSON.parse(storedDiff), false);

    // 3. Attention Critical clears when only known non-persistence exists, but real conflicts still surface
    const cleanEval = evaluateAttentionRules({
      items: [item],
      sales: [],
      syncSettings: {},
      latestReconcileRun: { id: 'rec_clean', conflict_count: 1, error_count: 0, completed_at: '2026-12-28T00:00:00Z' },
      reconcileItems: [{
        outcome: 'conflict',
        diff_json: JSON.stringify({
          field_summary: {
            conflict_fields: ['condition_description'],
            known_non_persistence: [{ field: 'condition_description', reason: 'missing_condition_enum' }]
          }
        })
      }],
      nowMs: Date.parse('2026-12-28T00:05:00Z')
    });
    assert.equal(cleanEval.findings.some(f => f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR), false);

    const realConflictEval = evaluateAttentionRules({
      items: [item],
      sales: [],
      syncSettings: {},
      latestReconcileRun: { id: 'rec_real', conflict_count: 1, error_count: 0, completed_at: '2026-12-28T00:00:00Z' },
      reconcileItems: [{
        outcome: 'conflict',
        diff_json: JSON.stringify({
          field_summary: {
            conflict_fields: ['aspects'],
            known_non_persistence: [{ field: 'condition_description', reason: 'missing_condition_enum' }]
          }
        })
      }],
      nowMs: Date.parse('2026-12-28T00:05:00Z')
    });
    assert.equal(realConflictEval.findings.some(f => f.rule === ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR), true);
  });

  test('Dismissal persists across baseline re-establish until Outpost condition_description changes', async () => {
    const db = createSqliteD1();
    const raw = db._raw;
    const userId = 'usr-dismiss';
    const itemId = 'item-dismiss-1';

    raw.prepare("INSERT INTO users (id, email, password_hash, name) VALUES (?, 'dm@test.local', 'h', 'DM')").run(userId);
    raw.prepare("INSERT INTO auction_invoices (id, user_id, invoice_ref) VALUES ('inv-d', ?, 'INV-D')").run(userId);
    raw.prepare("INSERT INTO auction_items (id, user_id, invoice_id, item_name, unit_price, true_total_cost, ebay_listing_id) VALUES (?, ?, 'inv-d', 'Used Item', 10, 10, '123456789012')").run(itemId, userId);
    const item = raw.prepare('SELECT * FROM auction_items WHERE id = ?').get(itemId);

    const outpostState = {
      title: 'Used Item',
      description: 'desc',
      condition_description: 'Original note',
      aspects: {},
      category_id: '100',
      condition: 'USED_EXCELLENT',
      current_list_price: 25,
      quantity: 1,
      image_urls: [],
      listing_status: 'Active',
      cert_number: null,
      authenticator: null
    };
    const ebayState = { ...outpostState, condition_description: 'Different eBay note' };

    await (await buildEstablishBaselineStatement(db, userId, item, outpostState, ebayState, 'b1')).run();
    const advStmt = await buildAdvanceBaselineStatement(
      db,
      userId,
      item,
      [{ field: 'condition_description', outpostValue: outpostState.condition_description, ebayValue: ebayState.condition_description }],
      'dismiss_1',
      null,
      { markDismissed: true }
    );
    await advStmt.run();

    // Re-establishing baseline MUST preserve dismissal while Outpost text is unchanged
    await (await buildEstablishBaselineStatement(db, userId, item, outpostState, ebayState, 'b2')).run();
    const snapAfterRebase = raw.prepare('SELECT * FROM ebay_sync_snapshots WHERE item_id = ?').get(itemId);
    const cmpSame = await compareThreeWay(snapAfterRebase, item, outpostState, ebayState);
    assert.equal(cmpSame.outcome, 'no_changes');
    assert.equal(cmpSame.field_summary.known_non_persistence.length, 1);

    // Changing Outpost value invalidates dismissal so it re-surfaces cleanly
    const editedOutpost = { ...outpostState, condition_description: 'Updated buyer note' };
    const cmpEdited = await compareThreeWay(snapAfterRebase, item, editedOutpost, ebayState);
    assert.equal(cmpEdited.outcome, 'push_available');
    assert.deepEqual(cmpEdited.field_summary.push_fields, ['condition_description']);

    // Direct helper check for supported enum without dismissal
    const npSupported = evaluateConditionDescriptionNonPersistence({
      outpostValue: 'Updated buyer note',
      ebayValue: 'Different eBay note',
      ebayCondition: 'USED_EXCELLENT',
      outpostHash: 'new_hash'
    });
    assert.equal(npSupported.isNonPersistent, false);
  });
});
