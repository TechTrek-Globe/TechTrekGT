import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { computeListingCompleteness } from '../functions/utils/listingCompleteness.js';
import {
  ATTENTION_RULES,
  evaluateAttentionRules,
  runAttentionDetection
} from '../functions/utils/attentionEngine.js';
import {
  onRequestGet as settingsGet,
  onRequestPut as settingsPut
} from '../functions/api/sync/settings.js';
import {
  onRequestCompletenessGet,
  onRequestSnapshotsGet
} from '../functions/api/comps/pricing.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

function createD1Adapter(sqliteDb) {
  const wrapStmt = (sql, binds = []) => ({
    bind(...args) {
      return wrapStmt(sql, args);
    },
    async first() {
      return sqliteDb.prepare(sql).get(...binds) ?? null;
    },
    async all() {
      return { results: sqliteDb.prepare(sql).all(...binds) || [] };
    },
    async run() {
      const info = sqliteDb.prepare(sql).run(...binds);
      return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
    },
    _exec() {
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('SELECT')) {
        return { results: sqliteDb.prepare(sql).all(...binds) || [] };
      }
      const info = sqliteDb.prepare(sql).run(...binds);
      return { success: true, meta: { changes: info.changes } };
    }
  });
  return {
    prepare: (sql) => wrapStmt(sql),
    async batch(stmts) {
      return stmts.map(s => s._exec());
    }
  };
}

function buildTestDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE outpost_sync_settings (
      user_id TEXT PRIMARY KEY,
      ebay_auto_sync INTEGER NOT NULL DEFAULT 0,
      ebay_sync_interval_m INTEGER NOT NULL DEFAULT 30,
      vscout_auto_sync INTEGER NOT NULL DEFAULT 0,
      vscout_sync_interval_m INTEGER NOT NULL DEFAULT 60,
      last_ebay_sync_at TEXT,
      last_vscout_sync_at TEXT,
      last_ebay_sync_status TEXT,
      last_ebay_sync_error TEXT,
      last_vscout_sync_status TEXT,
      last_vscout_sync_error TEXT,
      last_operations_sync_at TEXT,
      last_operations_sync_status TEXT,
      last_reconcile_at TEXT,
      last_reconcile_status TEXT,
      last_attention_run_at TEXT,
      last_attention_run_status TEXT,
      last_sync_all_at TEXT,
      last_sync_all_status TEXT,
      track_shipping_package INTEGER NOT NULL DEFAULT 1,
      track_storage_location INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE outpost_sync_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      sync_type TEXT NOT NULL,
      status TEXT NOT NULL,
      items_total INTEGER NOT NULL DEFAULT 0,
      items_synced INTEGER NOT NULL DEFAULT 0,
      items_failed INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      details TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE auction_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      item_name TEXT,
      sku TEXT,
      status TEXT,
      listing_status TEXT,
      platform TEXT,
      category TEXT,
      athlete_person TEXT,
      authenticator TEXT,
      cert_number TEXT,
      cert_verified INTEGER DEFAULT 0,
      item_condition TEXT,
      current_list_price REAL,
      buyer_shipping_cost REAL DEFAULT 0,
      est_shipping_cost REAL DEFAULT 6.95,
      true_total_cost REAL DEFAULT 20,
      floor_price REAL,
      min_sell_price REAL,
      platform_fee_pct REAL DEFAULT 0.136,
      platform_flat_fee REAL DEFAULT 0.4,
      boost_pct REAL DEFAULT 0,
      reprice_locked INTEGER DEFAULT 0,
      storage_location TEXT,
      image_url TEXT,
      ebay_listing_id TEXT,
      bundle_parent_id TEXT,
      date_listed TEXT,
      total_page_views_30d INTEGER,
      total_impressions_30d INTEGER,
      attributes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE auction_sales (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      item_id TEXT,
      sale_date TEXT,
      platform TEXT,
      gross_sale_price REAL,
      ebay_order_id TEXT,
      fee_reconciled_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE sync_reconcile_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      status TEXT
    );
    CREATE TABLE sync_reconcile_items (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      user_id TEXT,
      item_id TEXT,
      sku_snapshot TEXT,
      title_snapshot TEXT,
      ebay_listing_id TEXT,
      outcome TEXT,
      diff_json TEXT
    );
    CREATE TABLE ebay_oauth_tokens (
      user_id TEXT PRIMARY KEY,
      ebay_user_id TEXT,
      ebay_username TEXT,
      refresh_token_exp INTEGER
    );
    CREATE TABLE attention_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      rule TEXT NOT NULL
        CHECK(length(rule) > 0 AND substr(rule, 1, 1) GLOB '[a-z]' AND rule NOT GLOB '*[^a-z0-9_]*'),
      severity TEXT NOT NULL CHECK(severity IN ('critical', 'warning', 'info')),
      fingerprint TEXT NOT NULL,
      item_id TEXT,
      title TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'snoozed', 'dismissed', 'resolved')),
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      snoozed_until TEXT,
      dismissed_reason TEXT,
      dismissed_by TEXT CHECK(dismissed_by IS NULL OR dismissed_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
      resolved_at TEXT,
      resolution_evidence TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, fingerprint)
    );
    CREATE TABLE detection_runs (
      run_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK(trigger IN ('nightly', 'manual', 'post_pull')),
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      rules_evaluated INTEGER NOT NULL DEFAULT 0,
      items_opened INTEGER NOT NULL DEFAULT 0,
      items_updated INTEGER NOT NULL DEFAULT 0,
      items_auto_resolved INTEGER NOT NULL DEFAULT 0,
      errors_json TEXT NOT NULL DEFAULT '[]',
      subrequest_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sync_audit (
      id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'single',
      user_id TEXT NOT NULL,
      item_id TEXT,
      sku_snapshot TEXT,
      title_snapshot TEXT,
      actor TEXT NOT NULL,
      operation TEXT NOT NULL,
      direction TEXT NOT NULL,
      route TEXT,
      ebay_listing_id TEXT,
      ebay_offer_id TEXT,
      ebay_inventory_sku TEXT,
      preview_token TEXT,
      idempotency_key TEXT,
      payload_hash TEXT,
      changes_json TEXT NOT NULL DEFAULT '[]',
      result TEXT NOT NULL,
      ebay_error_json TEXT,
      reversible INTEGER NOT NULL DEFAULT 0,
      irreversible_reason TEXT,
      undo_of TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE item_comp_snapshots (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      item_id TEXT,
      status TEXT,
      valid_count INTEGER,
      median_landed REAL,
      p25_landed REAL,
      p75_landed REAL,
      query_text TEXT,
      fetched_at TEXT
    );
    CREATE TABLE ebay_sync_snapshots (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      item_id TEXT,
      ebay_snapshot_json TEXT
    );
    CREATE TABLE market_comps (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      item_id TEXT,
      source TEXT,
      landed_cost REAL,
      observed_at TEXT,
      created_at TEXT,
      is_valid INTEGER DEFAULT 1,
      snapshot_id TEXT
    );
    CREATE TABLE item_photo_verifications (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      item_id TEXT,
      health_status TEXT,
      broken_url_count INTEGER DEFAULT 0,
      low_res_url_count INTEGER DEFAULT 0,
      parity_status TEXT,
      visual_status TEXT,
      health_checked_at TEXT
    );
  `);
  raw.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run('u1', 'owner@example.com');
  return { raw, db: createD1Adapter(raw) };
}

function makeItemCompleteExceptPkgAndStorage(overrides = {}) {
  const aspects = {
    Brand: 'Test',
    Model: 'X1',
    Type: 'Widget',
    Color: 'Black',
    Material: 'Steel',
    Size: 'Medium',
    MPN: 'M123',
    UPC: '123456789012'
  };
  return {
    id: 'item-1',
    user_id: 'u1',
    item_name: 'Widget X1 Signed Jersey Display Case Frame Collector Edition',
    sku: 'OP-261226-AAA1',
    status: 'Listed',
    platform: 'eBay',
    item_condition: 'New',
    current_list_price: 50,
    floor_price: 25,
    est_shipping_cost: 0,
    storage_location: '',
    image_url: 'https://example.com/1.jpg',
    attributes: JSON.stringify({
      ebay_title: 'Widget X1 Signed Jersey Display Case Frame Collector Edition Brand New',
      ebay_description: 'A'.repeat(220),
      category_id: '12345',
      ebay_aspects: aspects,
      ebay_aspects_required: ['Brand', 'Model'],
      image_urls: Array.from({ length: 8 }, (_, i) => `https://example.com/${i + 1}.jpg`)
    }),
    ...overrides
  };
}

function makeEnv(db) {
  return { DB: db, MUSE_OWNER_USER_ID: 'u1' };
}

function makeAuthedRequest(url, method = 'GET', body = null) {
  const req = new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  setMuseAuthPayload(req, { userId: 'u1' });
  return req;
}

describe('Optional Shipping Package and Storage Bin Settings', () => {
  it('keeps default-ON completeness scoring parity (8 categories, max 100, package deductions present)', () => {
    const item = makeItemCompleteExceptPkgAndStorage();
    const res = computeListingCompleteness(item, { nowIso: '2026-12-26T12:00:00Z' });
    assert.equal(res.categories.length, 8);
    assert.equal(res.max_raw_points, 100);
    assert.equal(res.score, 90);
    assert.equal(res.ops_checklist.storage_location_enabled, true);
    assert.equal(res.ops_checklist.storage_location_set, false);
    const codes = res.categories.flatMap(c => c.deductions.map(d => d.code));
    assert.ok(codes.includes('missing_weight_oz'));
    assert.ok(codes.includes('missing_package_dims'));
    assert.ok(codes.includes('shipping_estimate_low'));
  });

  it('excludes shipping_package and re-normalizes 90 active points to 0-100 when disabled', () => {
    const perfectOther7 = makeItemCompleteExceptPkgAndStorage();
    const resFull = computeListingCompleteness(perfectOther7, {
      trackShippingPackage: false,
      nowIso: '2026-12-26T12:00:00Z'
    });
    assert.equal(resFull.categories.length, 7);
    assert.ok(!resFull.categories.some(c => c.key === 'shipping_package'));
    assert.equal(resFull.max_raw_points, 90);
    assert.equal(resFull.score, 100);
    assert.equal(resFull.grade, 'Excellent');
    const codes = resFull.categories.flatMap(c => c.deductions.map(d => d.code));
    assert.ok(!codes.includes('missing_weight_oz'));
    assert.ok(!codes.includes('missing_package_dims'));
    assert.ok(!codes.includes('shipping_estimate_low'));
    assert.equal(resFull.top_deductions.length, 0);

    // 72 / 90 -> 80 (Good): drop 18 points (missing_ebay_title=15 + missing_floor_price=3? Use title_short=5, desc_short=5, photos_under_4=10 -> -20 => 70/90 = 78; use title_short=5, desc_short=5, photos_under_8=5, price_below_floor=3 => -18 => 72/90 = 80)
    const item72 = makeItemCompleteExceptPkgAndStorage({
      current_list_price: 20,
      floor_price: 25,
      attributes: JSON.stringify({
        ebay_title: 'Short Title',
        ebay_description: 'Short buyer description text.',
        category_id: '12345',
        ebay_aspects: {
          Brand: 'Test', Model: 'X1', Type: 'Widget', Color: 'Black',
          Material: 'Steel', Size: 'Medium', MPN: 'M123', UPC: '123456789012'
        },
        ebay_aspects_required: ['Brand', 'Model'],
        image_urls: Array.from({ length: 4 }, (_, i) => `https://example.com/${i + 1}.jpg`)
      })
    });
    const res72 = computeListingCompleteness(item72, { trackShippingPackage: false });
    assert.equal(res72.score, 80);
    assert.equal(res72.grade, 'Good');

    // Minimal item with authentication N/A (10) + no required condition descriptors (4) = 14/90 -> 16 (Poor)
    const emptyItem = { id: 'empty', status: 'Listed', attributes: '{}' };
    const res0 = computeListingCompleteness(emptyItem, { trackShippingPackage: false });
    assert.equal(res0.max_raw_points, 90);
    assert.equal(res0.score, 16);
    assert.equal(res0.grade, 'Poor');
  });

  it('sets ops_checklist.storage_location_enabled to false without changing score when storage toggle is off', () => {
    const item = makeItemCompleteExceptPkgAndStorage();
    const resOn = computeListingCompleteness(item, { trackStorageLocation: true });
    const resOff = computeListingCompleteness(item, { trackStorageLocation: false });
    assert.equal(resOff.ops_checklist.storage_location_enabled, false);
    assert.equal(resOff.score, resOn.score);
    assert.equal(resOff.max_raw_points, resOn.max_raw_points);
  });

  it('round-trips GET/PUT /api/sync/settings, preserves existing sync columns, and auto-resolves/reopens Attention without deleting item data', async () => {
    const { raw, db } = buildTestDb();
    const env = makeEnv(db);

    // Pre-populate sync settings with freshness values
    raw.prepare(`
      INSERT INTO outpost_sync_settings (
        user_id, ebay_auto_sync, ebay_sync_interval_m, vscout_auto_sync, vscout_sync_interval_m,
        last_ebay_sync_at, last_sync_all_at, last_sync_all_status
      ) VALUES (?, 1, 45, 1, 90, '2026-12-26 07:00:00', '2026-12-26 07:05:00', 'success')
    `).run('u1');

    const itemMissing = makeItemCompleteExceptPkgAndStorage({ id: 'item-missing', ebay_listing_id: '111222333444' });
    const itemWithDataAttrs = JSON.stringify({
      weight_oz: 16,
      pkg_length_in: 10,
      pkg_width_in: 8,
      pkg_height_in: 4,
      ebay_title: 'Widget With Package Data Already Present Title Over Fifty Characters',
      ebay_description: 'B'.repeat(220),
      category_id: '12345',
      ebay_aspects: { Brand: 'Test', Model: 'X1' },
      ebay_aspects_required: ['Brand', 'Model']
    });
    const itemWithData = makeItemCompleteExceptPkgAndStorage({
      id: 'item-data',
      sku: 'OP-261226-BBB2',
      ebay_listing_id: '555666777888',
      storage_location: 'Bin A-4',
      attributes: itemWithDataAttrs
    });

    for (const it of [itemMissing, itemWithData]) {
      raw.prepare(`
        INSERT INTO auction_items (
          id, user_id, item_name, sku, status, platform, item_condition,
          current_list_price, floor_price, est_shipping_cost, storage_location,
          image_url, ebay_listing_id, attributes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        it.id, it.user_id, it.item_name, it.sku, it.status, it.platform, it.item_condition,
        it.current_list_price, it.floor_price, it.est_shipping_cost, it.storage_location,
        it.image_url, it.ebay_listing_id, it.attributes
      );
    }

    // Defaults are 1
    const getRes0 = await settingsGet({ request: makeAuthedRequest('https://techtrekgt.com/outpost/api/sync/settings'), env });
    const getJson0 = await getRes0.json();
    assert.equal(getJson0.settings.track_shipping_package, 1);
    assert.equal(getJson0.settings.track_storage_location, 1);

    // Seed open alerts
    await runAttentionDetection(env, 'u1', { trigger: 'manual', actor: 'test', mode: 'd1_only' });
    const openBefore = raw.prepare("SELECT fingerprint, status FROM attention_items WHERE user_id = ? AND status = 'open'").all('u1');
    const fpsBefore = openBefore.map(r => r.fingerprint);
    assert.ok(fpsBefore.includes(`group:${ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS}`));
    assert.ok(fpsBefore.includes(`group:${ATTENTION_RULES.MISSING_STORAGE_LOCATION}`));

    // Turn shipping package OFF
    const putRes1 = await settingsPut({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/sync/settings', 'PUT', { track_shipping_package: 0 }),
      env
    });
    const putJson1 = await putRes1.json();
    assert.equal(putJson1.settings.track_shipping_package, 0);
    assert.equal(putJson1.settings.track_storage_location, 1);
    assert.equal(putJson1.settings.ebay_auto_sync, 1);
    assert.equal(putJson1.settings.ebay_sync_interval_m, 45);
    assert.equal(putJson1.settings.last_ebay_sync_at, '2026-12-26 07:00:00');
    assert.equal(putJson1.settings.last_sync_all_at, '2026-12-26 07:05:00');

    const pkgAlertAfterOff = raw.prepare("SELECT status FROM attention_items WHERE user_id = ? AND fingerprint = ?")
      .get('u1', `group:${ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS}`);
    const storageAlertAfterPkgOff = raw.prepare("SELECT status FROM attention_items WHERE user_id = ? AND fingerprint = ?")
      .get('u1', `group:${ATTENTION_RULES.MISSING_STORAGE_LOCATION}`);
    assert.equal(pkgAlertAfterOff.status, 'resolved');
    assert.equal(storageAlertAfterPkgOff.status, 'open');

    // Completeness & snapshot endpoints honor toggle OFF
    const compRes = await onRequestCompletenessGet({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/items/completeness?status=Listed'),
      env
    });
    const compJson = await compRes.json();
    const rowMissing = compJson.items.find(i => i.item_id === 'item-missing');
    assert.equal(rowMissing.score, 100);
    assert.equal(rowMissing.grade, 'Excellent');

    const snapRes = await onRequestSnapshotsGet({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/comps/snapshots?item_id=item-missing'),
      env
    });
    const snapJson = await snapRes.json();
    assert.equal(snapJson.completeness.max_raw_points, 90);
    assert.equal(snapJson.completeness.score, 100);
    assert.equal(snapJson.completeness.ops_checklist.storage_location_enabled, true);

    // Turn storage OFF
    const putRes2 = await settingsPut({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/sync/settings', 'PUT', { track_storage_location: 0 }),
      env
    });
    const putJson2 = await putRes2.json();
    assert.equal(putJson2.settings.track_storage_location, 0);

    const storageAlertAfterOff = raw.prepare("SELECT status FROM attention_items WHERE user_id = ? AND fingerprint = ?")
      .get('u1', `group:${ATTENTION_RULES.MISSING_STORAGE_LOCATION}`);
    assert.equal(storageAlertAfterOff.status, 'resolved');

    const snapRes2 = await onRequestSnapshotsGet({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/comps/snapshots?item_id=item-missing'),
      env
    });
    const snapJson2 = await snapRes2.json();
    assert.equal(snapJson2.completeness.ops_checklist.storage_location_enabled, false);

    // Verify zero mutation to existing item package/storage data
    const savedDataItem = raw.prepare('SELECT storage_location, attributes FROM auction_items WHERE id = ?').get('item-data');
    assert.equal(savedDataItem.storage_location, 'Bin A-4');
    assert.equal(savedDataItem.attributes, itemWithDataAttrs);

    // Turn both back ON -> alerts reopen and scoring restores immediately
    await settingsPut({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/sync/settings', 'PUT', {
        track_shipping_package: 1,
        track_storage_location: 1
      }),
      env
    });
    const pkgAlertReopened = raw.prepare("SELECT status FROM attention_items WHERE user_id = ? AND fingerprint = ?")
      .get('u1', `group:${ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS}`);
    const storageAlertReopened = raw.prepare("SELECT status FROM attention_items WHERE user_id = ? AND fingerprint = ?")
      .get('u1', `group:${ATTENTION_RULES.MISSING_STORAGE_LOCATION}`);
    assert.equal(pkgAlertReopened.status, 'open');
    assert.equal(storageAlertReopened.status, 'open');

    const snapRes3 = await onRequestSnapshotsGet({
      request: makeAuthedRequest('https://techtrekgt.com/outpost/api/comps/snapshots?item_id=item-missing'),
      env
    });
    const snapJson3 = await snapRes3.json();
    assert.equal(snapJson3.completeness.max_raw_points, 100);
    assert.equal(snapJson3.completeness.score, 90);
    assert.equal(snapJson3.completeness.ops_checklist.storage_location_enabled, true);
  });

  it('keeps missing_package_weight_dims and missing_storage_location in evaluatedRules when disabled', () => {
    const item = makeItemCompleteExceptPkgAndStorage({ ebay_listing_id: '111222333444' });
    const { findings, evaluatedRules } = evaluateAttentionRules({
      items: [item],
      syncSettings: { track_shipping_package: 0, track_storage_location: 0 },
      mode: 'd1_only',
      nowMs: Date.parse('2026-12-26T12:00:00Z')
    });
    assert.ok(evaluatedRules.has(ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS));
    assert.ok(evaluatedRules.has(ATTENTION_RULES.MISSING_STORAGE_LOCATION));
    assert.ok(!findings.some(f => f.rule === ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS));
    assert.ok(!findings.some(f => f.rule === ATTENTION_RULES.MISSING_STORAGE_LOCATION));
  });
});
