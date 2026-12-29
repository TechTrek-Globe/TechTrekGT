import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ATTENTION_RULES,
  evaluateAttentionRules,
  wakeExpiredSnoozes,
  runAttentionDetection,
  getAttentionQueue,
  resolvePrimaryImageUrl
} from '../functions/utils/attentionEngine.js';
import {
  formatEvidenceEntries,
  getEbayItemUrl
} from '../src/utils/attentionHelpers.js';
import {
  onRequestGet as attentionGet,
  onRequestDismiss as attentionDismiss,
  onRequestSnooze as attentionSnooze,
  onRequestReopen as attentionReopen
} from '../functions/api/attention.js';
import { onRequestPut as itemPut } from '../functions/api/items/[id].js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

function createMockDb(seed = {}) {
  const tables = {
    auction_items: (seed.auction_items || []).map(r => ({ ...r })),
    auction_sales: (seed.auction_sales || []).map(r => ({ ...r })),
    outpost_sync_settings: (seed.outpost_sync_settings || []).map(r => ({ ...r })),
    outpost_sync_history: (seed.outpost_sync_history || []).map(r => ({ ...r })),
    sync_reconcile_runs: (seed.sync_reconcile_runs || []).map(r => ({ ...r })),
    sync_reconcile_items: (seed.sync_reconcile_items || []).map(r => ({ ...r })),
    ebay_oauth_tokens: (seed.ebay_oauth_tokens || []).map(r => ({ ...r })),
    attention_items: (seed.attention_items || []).map(r => ({ ...r })),
    detection_runs: (seed.detection_runs || []).map(r => ({ ...r })),
    sync_audit: (seed.sync_audit || []).map(r => ({ ...r })),
    auction_item_images: [],
    ebay_fee_reconciliations: [],
    auction_platforms: []
  };

  const nowSqlite = () => new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');

  function exec(sql, binds = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT \* FROM auction_items WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM auction_items WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT id, sku, item_name, ebay_listing_id, status, listing_status(?:, image_url, attributes(?:, current_list_price)?)? FROM auction_items WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM auction_sales WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_sales.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM outpost_sync_settings WHERE user_id = \?$/i.test(q)) {
      return { results: tables.outpost_sync_settings.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM sync_reconcile_runs WHERE user_id = \?/i.test(q)) {
      return { results: tables.sync_reconcile_runs.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT user_id, ebay_user_id, ebay_username, refresh_token_exp FROM ebay_oauth_tokens WHERE user_id = \?/i.test(q)) {
      return { results: tables.ebay_oauth_tokens.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT COUNT\(\*\) AS (?:cnt|count|used)/i.test(q) && /outpost_sync_history/i.test(q)) {
      return { results: [{ cnt: tables.outpost_sync_history.length, count: tables.outpost_sync_history.length, used: tables.outpost_sync_history.length }] };
    }
    if (/^SELECT item_id, sku_snapshot, title_snapshot/i.test(q)) {
      return { results: tables.sync_reconcile_items.filter(r => r.run_id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM attention_items WHERE user_id = \? AND status = 'snoozed'/i.test(q)) {
      const now = Date.now();
      return {
        results: tables.attention_items.filter(r =>
          r.user_id === binds[0] && r.status === 'snoozed' && r.snoozed_until &&
          new Date(r.snoozed_until.replace(' ', 'T') + (r.snoozed_until.endsWith('Z') ? '' : 'Z')).getTime() <= now
        ).map(r => ({ ...r }))
      };
    }
    if (/^SELECT \* FROM attention_items WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.attention_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM attention_items WHERE user_id = \?/i.test(q)) {
      const sevRank = { critical: 1, warning: 2, info: 3 };
      return {
        results: tables.attention_items
          .filter(r => r.user_id === binds[0])
          .sort((a, b) => (sevRank[a.severity] - sevRank[b.severity]) || String(a.first_seen_at).localeCompare(String(b.first_seen_at)))
          .map(r => ({ ...r }))
      };
    }
    if (/^SELECT \* FROM detection_runs WHERE user_id = \?/i.test(q)) {
      return { results: [...tables.detection_runs].filter(r => r.user_id === binds[0]).reverse() };
    }
    if (/^INSERT INTO attention_items/i.test(q)) {
      const [id, user_id, rule, severity, fingerprint, item_id, title, evidence_json] = binds;
      const ts = nowSqlite();
      tables.attention_items.push({
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json,
        status: 'open', first_seen_at: ts, last_seen_at: ts, occurrence_count: 1,
        snoozed_until: null, dismissed_reason: null, dismissed_by: null,
        resolved_at: null, resolution_evidence: null, created_at: ts, updated_at: ts
      });
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'open', snoozed_until = NULL, updated_at = datetime\('now'\) WHERE id = \? AND user_id = \? AND status = 'snoozed'/i.test(q)) {
      const row = tables.attention_items.find(r => r.id === binds[0] && r.user_id === binds[1] && r.status === 'snoozed');
      if (row) { row.status = 'open'; row.snoozed_until = null; row.updated_at = nowSqlite(); }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'open', severity = \?, title = \?, evidence_json = \?, last_seen_at = datetime\('now'\), occurrence_count = occurrence_count \+ 1, dismissed_reason = NULL/i.test(q)) {
      const [severity, title, evidence_json, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          status: 'open', severity, title, evidence_json, last_seen_at: nowSqlite(),
          occurrence_count: (row.occurrence_count || 1) + 1, dismissed_reason: null,
          dismissed_by: null, resolved_at: null, resolution_evidence: null, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'open', severity = \?, title = \?, evidence_json = \?, last_seen_at = datetime\('now'\), occurrence_count = occurrence_count \+ 1, resolved_at = NULL/i.test(q)) {
      const [severity, title, evidence_json, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          status: 'open', severity, title, evidence_json, last_seen_at: nowSqlite(),
          occurrence_count: (row.occurrence_count || 1) + 1, resolved_at: null,
          resolution_evidence: null, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET severity = \?, title = \?, evidence_json = \?, last_seen_at = datetime\('now'\), occurrence_count = occurrence_count \+ 1/i.test(q)) {
      const [severity, title, evidence_json, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          severity, title, evidence_json, last_seen_at: nowSqlite(),
          occurrence_count: (row.occurrence_count || 1) + 1, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'resolved'/i.test(q)) {
      const [resolution_evidence, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          status: 'resolved', snoozed_until: null, resolved_at: nowSqlite(),
          resolution_evidence, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'dismissed'/i.test(q)) {
      const [reason, actor, evidence_json, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          status: 'dismissed', snoozed_until: null, dismissed_reason: reason,
          dismissed_by: actor, evidence_json, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'snoozed'/i.test(q)) {
      const [snoozed_until, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, { status: 'snoozed', snoozed_until, updated_at: nowSqlite() });
      }
      return { results: [], success: true };
    }
    if (/^UPDATE attention_items SET status = 'open', snoozed_until = NULL, dismissed_reason = NULL/i.test(q)) {
      const [evidence_json, id, user_id] = binds;
      const row = tables.attention_items.find(r => r.id === id && r.user_id === user_id);
      if (row) {
        Object.assign(row, {
          status: 'open', snoozed_until: null, dismissed_reason: null, dismissed_by: null,
          resolved_at: null, resolution_evidence: null, evidence_json, updated_at: nowSqlite()
        });
      }
      return { results: [], success: true };
    }
    if (/^INSERT INTO detection_runs/i.test(q)) {
      const [run_id, user_id, trigger, started_at, rules_evaluated, items_opened, items_updated, items_auto_resolved, errors_json, subrequest_count] = binds;
      tables.detection_runs.push({
        run_id, user_id, trigger, started_at, completed_at: nowSqlite(),
        rules_evaluated, items_opened, items_updated, items_auto_resolved,
        errors_json, subrequest_count
      });
      return { results: [], success: true };
    }
    if (/^INSERT INTO sync_audit/i.test(q)) {
      const [
        id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
        actor, operation, direction, route, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        preview_token, idempotency_key, payload_hash, changes_json, result, ebay_error_json,
        reversible, irreversible_reason, undo_of, notes
      ] = binds;
      tables.sync_audit.push({
        id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
        actor, operation, direction, route, ebay_listing_id, ebay_offer_id, ebay_inventory_sku,
        preview_token, idempotency_key, payload_hash, changes_json, result, ebay_error_json,
        reversible, irreversible_reason, undo_of, notes, created_at: nowSqlite()
      });
      return { results: [], success: true };
    }
    if (/^UPDATE auction_items SET/i.test(q)) {
      const id = binds[binds.length - 2];
      const userId = binds[binds.length - 1];
      const row = tables.auction_items.find(r => r.id === id && r.user_id === userId);
      if (row) {
        // Store updated attributes JSON if present at index 37 in items/[id].js UPDATE
        if (typeof binds[37] === 'string' && binds[37].startsWith('{')) row.attributes = binds[37];
      }
      return { results: [], success: true };
    }
    return { results: [], success: true };
  }

  return {
    tables,
    prepare(sql) {
      let binds = [];
      return {
        bind(...args) { binds = args; return this; },
        async all() { return exec(sql, binds); },
        async first() { return exec(sql, binds).results?.[0] || null; },
        async run() { return exec(sql, binds); }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    }
  };
}

function makeMuseReq(url, method = 'GET', body = undefined) {
  const req = new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': 'test-muse-key' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  setMuseAuthPayload(req, { userId: 'u1', email: 'owner@test.local', name: null });
  return req;
}

describe('Recommendation #2: Unified Attention Queue & Audit Fix', () => {
  const NOW = new Date('2026-12-22T13:14:00Z').getTime(); // 8:14 AM EST Dec 22

  it('detects Dec 21 overnight Scheduled Pull gap as Critical', () => {
    const { findings } = evaluateAttentionRules({
      items: [],
      syncSettings: {
        ebay_auto_sync: 1,
        ebay_sync_interval_m: 30,
        last_ebay_sync_at: '2026-12-22 04:26:09',
        last_ebay_sync_status: 'success'
      },
      nowMs: NOW
    });
    const overdue = findings.find(f => f.rule === ATTENTION_RULES.SCHEDULED_PULL_OVERDUE);
    assert.ok(overdue, 'scheduled_pull_overdue must fire on Dec 21 gap');
    assert.equal(overdue.severity, 'critical');
    assert.equal(overdue.evidence.overdue_threshold_minutes, 75);
    assert.ok(overdue.evidence.elapsed_minutes > 500);
  });

  it('detects TUBR exact duplicates (listing_id, sku, cert_number) and fuzzy candidate pairs', () => {
    const { findings } = evaluateAttentionRules({
      items: [
        { id: 'item-1', user_id: 'u1', sku: 'OP-TUBR-1', item_name: 'TUBR Gordo Case', status: 'Listed', ebay_listing_id: '336816297681', cert_number: 'WB100001', authenticator: 'Beckett' },
        { id: 'item-2', user_id: 'u1', sku: ' op-tubr-1 ', item_name: 'TUBR Gordo Case', status: 'Available', ebay_listing_id: '336816297681', cert_number: 'wb100001', authenticator: 'BAS' },
        { id: 'item-3', user_id: 'u1', sku: 'OP-TS-1', item_name: 'Taylor Swift Signed CD Insert', status: 'Available', authenticator: 'PSA' },
        { id: 'item-4', user_id: 'u1', sku: 'OP-TS-2', item_name: 'Taylor Swift Signed CD Insert', status: 'Available', authenticator: 'PSA/DNA' }
      ],
      nowMs: NOW
    });
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.DUPLICATE_EXACT_LISTING_ID));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.DUPLICATE_EXACT_SKU));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.DUPLICATE_EXACT_CERT));
    const fuzzy = findings.find(f => f.rule === ATTENTION_RULES.DUPLICATE_FUZZY_CANDIDATE);
    assert.ok(fuzzy, 'fuzzy candidate must fire on Taylor Swift pair');
    assert.equal(fuzzy.evidence.candidate_only, true);
    assert.equal(fuzzy.evidence.never_auto_merge, true);
  });

  it('fires on Rosas unlinked glove, 8 below-floor items, zero price, cert unverified >14d, and Tucker mismatch', () => {
    const belowFloorItems = Array.from({ length: 8 }, (_, idx) => ({
      id: `item-bf-${idx}`,
      user_id: 'u1',
      sku: `OP-BF-${idx}`,
      item_name: `Below Floor Item ${idx}`,
      status: 'Listed',
      listing_status: 'Active',
      ebay_listing_id: `33670000000${idx}`,
      ebay_offer_id: `off-${idx}`,
      ebay_inventory_sku: `OP-BF-${idx}`,
      current_list_price: 40,
      min_sell_price: 50,
      date_listed: '2026-07-01',
      authenticator: idx === 0 ? 'JSA' : 'Beckett',
      cert_number: idx === 0 ? 'WB833066' : `4W1000${idx}`,
      cert_verified: 0,
      attributes: JSON.stringify({ ebay_title: `Title ${idx}` })
    }));
    const items = [
      ...belowFloorItems,
      {
        id: 'item-rosas',
        user_id: 'u1',
        sku: 'OP-261107-S3G9',
        item_name: 'Raul Rosas Jr. Signed Glove',
        status: 'Listed',
        listing_status: 'Active',
        current_list_price: 0,
        ebay_listing_id: null,
        ebay_offer_id: null,
        ebay_inventory_sku: null,
        attributes: '{}'
      }
    ];
    const canonical = {
      activeListings: items.filter(i => i.ebay_listing_id).map(i => ({
        listing_id: i.ebay_listing_id, sku: i.sku, title: i.item_name, status: 'Active', quantity: 1, price: 40
      })),
      rawByListingId: new Map([
        ['336700000000', {
          liveInventory: { product: { aspects: { 'Certification Number': ['WB833190'], 'Autograph Authentication': ['JSA'] } } },
          liveOffer: { status: 'PUBLISHED', availableQuantity: 1, listing: { listingId: '336700000000', listingStatus: 'ACTIVE' } }
        }]
      ]),
      rawBySku: new Map()
    };

    const { findings } = evaluateAttentionRules({ items, canonical, nowMs: NOW });
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.LISTED_WITHOUT_EBAY_ID && f.item_id === 'item-rosas'));
    assert.equal(findings.filter(f => f.rule === ATTENTION_RULES.PRICE_BELOW_FLOOR).length, 8);
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.PRICE_ZERO_OR_MISSING && f.item_id === 'item-rosas'));
    assert.equal(findings.filter(f => f.rule === ATTENTION_RULES.CERT_UNVERIFIED_AGED).length, 8);
    const tucker = findings.find(f => f.rule === ATTENTION_RULES.CERT_OR_AUTH_RECONCILE_MISMATCH && f.item_id === 'item-bf-0');
    assert.ok(tucker, 'Tucker cert mismatch must fire from canonical aspects');
    assert.equal(tucker.evidence.outpost_cert, 'WB833066');
    assert.equal(tucker.evidence.ebay_cert, 'WB833190');
  });

  it('distinguishes Sold+Active live on eBay (Critical) vs D1-only stale Active (Warning), plus qty 0 and orphan rules', () => {
    const { findings } = evaluateAttentionRules({
      items: [
        { id: 's-live', user_id: 'u1', sku: 'S1', item_name: 'Sold Live', status: 'Sold', listing_status: 'Active', ebay_listing_id: '111111111111' },
        { id: 's-stale', user_id: 'u1', sku: 'S2', item_name: 'Sold Stale', status: 'Sold', listing_status: 'Active', ebay_listing_id: '222222222222' },
        { id: 'l-miss', user_id: 'u1', sku: 'L1', item_name: 'Listed Missing', status: 'Listed', listing_status: 'Active', ebay_listing_id: '333333333333' }
      ],
      canonical: {
        activeListings: [
          { listing_id: '111111111111', sku: 'S1', title: 'Sold Live', status: 'Active', quantity: 0, price: 50 },
          { listing_id: '999999999999', sku: 'ORPH', title: 'Orphan Listing', status: 'Active', quantity: 1, price: 25 }
        ],
        rawByListingId: new Map(),
        rawBySku: new Map()
      },
      nowMs: NOW
    });
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY && f.severity === 'critical' && f.item_id === 's-live'));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.EBAY_ACTIVE_ZERO_QTY && f.severity === 'critical'));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.EBAY_ACTIVE_NO_OUTPOST && f.severity === 'critical'));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.OUTPOST_LISTED_MISSING_ON_EBAY && f.severity === 'critical' && f.item_id === 'l-miss'));
    assert.ok(findings.find(f => f.rule === ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE && f.severity === 'warning' && f.item_id === 's-stale'));
  });

  it('preserves dismiss_snapshot on dismissed price_below_floor and reopens on price cut or floor raise', async () => {
    const db = createMockDb({
      auction_items: [{
        id: 'item-lehman', user_id: 'u1', sku: 'OP-260624-SR2B', item_name: 'Ari Lehman Mask',
        status: 'Listed', listing_status: 'Active', ebay_listing_id: '336679216292',
        ebay_offer_id: 'off-1', ebay_inventory_sku: 'OP-260624-SR2B',
        current_list_price: 39, min_sell_price: 74.94, date_listed: '2026-07-09',
        attributes: JSON.stringify({ ebay_title: 'Ari Lehman Mask' })
      }]
    });
    const env = { DB: db };
    await runAttentionDetection(env, 'u1', { mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW });
    const bf = db.tables.attention_items.find(a => a.rule === ATTENTION_RULES.PRICE_BELOW_FLOOR);
    assert.ok(bf);

    // Dismiss with reason via API
    const disRes = await attentionDismiss({
      request: makeMuseReq(`https://techtrekgt.com/outpost/api/attention/${bf.id}/dismiss`, 'POST', { reason: 'deliberate hold' }),
      env,
      params: { id: bf.id }
    });
    assert.equal(disRes.status, 200);
    assert.equal(bf.status, 'dismissed');

    // Re-run unchanged -> must stay dismissed AND preserve dismiss_snapshot
    await runAttentionDetection(env, 'u1', { mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW + 1000 });
    assert.equal(bf.status, 'dismissed');
    const evAfterHold = JSON.parse(bf.evidence_json);
    assert.equal(evAfterHold.dismiss_snapshot.price, 39);
    assert.equal(evAfterHold.dismiss_snapshot.floor, 74.94);

    // Lower price -> must auto-reopen
    db.tables.auction_items[0].current_list_price = 35;
    await runAttentionDetection(env, 'u1', { mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW + 2000 });
    assert.equal(bf.status, 'open');
    assert.ok(db.tables.sync_audit.some(a => a.operation === 'attention_reopened'));
  });

  it('audits snooze wakeup on read, member-cleared grouped updates, and fingerprint mode transitions', async () => {
    const db = createMockDb({
      auction_items: Array.from({ length: 5 }, (_, i) => ({
        id: `item-t-${i}`, user_id: 'u1', sku: `OP-T-${i}`, item_name: `Item ${i}`,
        status: 'Listed', listing_status: 'Active', current_list_price: 50, min_sell_price: 20,
        storage_location: '', attributes: '{}'
      }))
    });
    const env = { DB: db };
    await runAttentionDetection(env, 'u1', { mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW });

    // 5 items missing ebay_title => grouped mode
    assert.ok(db.tables.attention_items.some(a => a.fingerprint === 'group:missing_ebay_title' && a.status === 'open'));

    // Snooze storage group with past time -> GET /api/attention wakes & audits
    const stor = db.tables.attention_items.find(a => a.fingerprint === 'group:missing_storage_location');
    stor.status = 'snoozed';
    stor.snoozed_until = '2020-01-01 00:00:00';
    await attentionGet({ request: makeMuseReq('https://techtrekgt.com/outpost/api/attention?status=open'), env });
    assert.equal(stor.status, 'open');
    assert.ok(db.tables.sync_audit.some(a => a.operation === 'attention_reopened' && a.route === 'wakeExpiredSnoozes'));

    // Clear 1 item's storage_location -> member-cleared audit (5 -> 4)
    db.tables.auction_items[0].storage_location = 'BIN-A1';
    // Set 1 ebay_title -> drops 5 -> 4, switching missing_ebay_title from grouped to per_item!
    db.tables.auction_items[0].attributes = JSON.stringify({ ebay_title: 'Title 0' });
    await runAttentionDetection(env, 'u1', { mode: 'd1_only', trigger: 'manual', actor: 'muse_api', nowMs: NOW + 5000 });

    assert.ok(db.tables.sync_audit.some(a => a.operation === 'attention_member_cleared'));
    const oldGroup = db.tables.attention_items.find(a => a.fingerprint === 'group:missing_ebay_title');
    assert.equal(oldGroup.status, 'resolved');
    assert.match(oldGroup.resolution_evidence, /Mode transition/);
    assert.equal(db.tables.attention_items.filter(a => a.rule === 'missing_ebay_title' && a.status === 'open').length, 4);
  });

  it('enforces mandatory reason on dismiss (all actors) and snooze (muse_api), plus failed run Critical item', async () => {
    const db = createMockDb({
      attention_items: [{
        id: 'att-1', user_id: 'u1', rule: 'price_below_floor', severity: 'warning',
        fingerprint: 'item:price_below_floor:item-1', item_id: 'item-1', title: 'Test',
        evidence_json: JSON.stringify({ price: 30, floor: 50 }), status: 'open'
      }]
    });
    const env = { DB: db };
    const badDismiss = await attentionDismiss({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/attention/att-1/dismiss', 'POST', { reason: '' }),
      env, params: { id: 'att-1' }
    });
    assert.equal(badDismiss.status, 400);

    const badSnooze = await attentionSnooze({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/attention/att-1/snooze', 'POST', { days: 7 }),
      env, params: { id: 'att-1' }
    });
    assert.equal(badSnooze.status, 400);

    // Failed canonical fetch opens Critical detection_run_failed (never degrades)
    const run = await runAttentionDetection(env, 'u1', {
      mode: 'full', trigger: 'manual', actor: 'muse_api',
      accessToken: 'fake', nowMs: NOW
    });
    // Without mocked fetch, canonical call throws -> recorded in errors & Critical item opened
    assert.ok(run.errors.length >= 1);
    assert.ok(db.tables.attention_items.some(a => a.rule === ATTENTION_RULES.DETECTION_RUN_FAILED && a.severity === 'critical'));
  });

  it('audits CLIENT_SETTABLE_ATTR_KEYS edits (ebay_title, ebay_description, ebay_aspects, weight_oz) in PUT /api/items/:id', async () => {
    const db = createMockDb({
      auction_items: [{
        id: 'item-336679216292', user_id: 'u1', sku: 'OP-260624-SR2B', item_name: 'Ari Lehman Mask',
        status: 'Listed', listing_status: 'Active', current_list_price: 39, est_shipping_cost: 6.95,
        platform_fee_pct: 0.1325, platform_flat_fee: 0.3, boost_pct: 0, target_margin_pct: 0.2,
        true_total_cost: 20, unit_price: 20, attributes: JSON.stringify({ ebay_title: 'Old Title' })
      }]
    });
    const env = { DB: db };
    const dryRes = await itemPut({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/item-336679216292', 'PUT', {
        dry_run: true,
        ebay_title: 'New Title',
        ebay_description: '<p>Desc</p>',
        weight_oz: 16
      }),
      env
    });
    const dryJson = await dryRes.json();
    assert.equal(dryJson.no_changes, false);
    assert.ok(dryJson.changed.includes('ebay_title'));
    assert.ok(dryJson.changed.includes('ebay_description'));
    assert.ok(dryJson.changed.includes('weight_oz'));

    const liveRes = await itemPut({
      request: makeMuseReq('https://techtrekgt.com/outpost/api/items/item-336679216292', 'PUT', {
        ebay_title: 'New Title',
        attributes: { ebay_aspects: { Player: ['Jason'] } }
      }),
      env
    });
    const liveJson = await liveRes.json();
    assert.ok(liveJson.operation_id, 'attribute-only edit must return operation_id');
    const audit = db.tables.sync_audit.find(a => a.operation_id === liveJson.operation_id);
    assert.ok(audit, 'local_edit sync_audit row must be written');
    assert.equal(audit.operation, 'local_edit');
    const changes = JSON.parse(audit.changes_json);
    assert.ok(changes.some(c => c.field === 'ebay_title' && c.before === 'Old Title' && c.after === 'New Title'));
    assert.ok(changes.some(c => c.field === 'ebay_aspects'));
  });

  it('enriches sale_fee_discrepancy, unmatched_ebay_order, open_return_or_cancel_action, and omits raw UUIDs from titles', async () => {
    const items = [
      {
        id: 'item-whisky',
        user_id: 'u1',
        sku: 'OP-260902-2BED',
        item_name: 'TSUKIGLASS Premium Japanese Whisky Smoker Kit',
        status: 'Sold',
        listing_status: 'Ended',
        ebay_listing_id: '336799999001',
        image_url: 'https://i.ebayimg.com/images/g/whisky/s-l500.jpg',
        attributes: '{}'
      },
      {
        id: 'item-drift',
        user_id: 'u1',
        sku: 'OP-260820-DRFT',
        item_name: 'Vintage Signed Baseball Card Display',
        status: 'Sold',
        listing_status: 'Ended',
        ebay_listing_id: '336799999002',
        attributes: JSON.stringify({ ebay_image_url: 'http://i.ebayimg.com/images/g/drift/s-l500.jpg' })
      }
    ];
    const sales = [
      {
        id: 'sale-2de0ad57-b973-4351-a37f-71937c9b1fd5',
        user_id: 'u1',
        item_id: 'item-whisky',
        platform: 'eBay',
        gross_sale_price: 37.21,
        buyer_handle: 'whisky_buyer_1',
        sale_date: '2026-09-14',
        ebay_order_id: null,
        fee_reconciled_at: null,
        platform_fees_amt: 5.10,
        actual_shipping_cost: 6.50
      },
      {
        id: 'sale-99999999-aaaa-bbbb-cccc-111111111111',
        user_id: 'u1',
        item_id: 'item-drift',
        platform: 'eBay',
        gross_sale_price: 50.00,
        buyer_handle: 'card_collector',
        sale_date: '2026-10-01',
        ebay_order_id: '16-15575-99999',
        fee_reconciled_at: '2026-10-02',
        platform_fees_amt: 4.00,
        actual_shipping_cost: 5.00
      }
    ];
    const opsRecons = [
      {
        sale_id: 'sale-99999999-aaaa-bbbb-cccc-111111111111',
        final_value_fee: 7.25,
        regulatory_fee: 0.25,
        shipping_label_cost: 6.50
      }
    ];
    const opsOrders = [
      {
        ebay_order_id: '16-15575-24840',
        item_id: null,
        sale_id: null,
        sku: null,
        ebay_listing_id: '336788888123',
        title_snapshot: 'Vintage Magic Holetite Pencil Buttonhole Trick',
        buyer_handle: 'magic_fan',
        order_created_at: '2026-12-15 12:00:00',
        order_payment_status: 'PAID',
        order_fulfillment_status: 'FULFILLED',
        cancel_state: 'NONE_REQUESTED',
        gross_item_amount: 8.00
      }
    ];
    const opsCases = [
      {
        id: 'case-1',
        case_source: 'post_order',
        external_case_id: '555000111',
        ebay_order_id: '16-15575-99999',
        item_id: 'item-drift',
        case_type: 'return',
        case_status: 'OPEN',
        requires_action: 1,
        claim_amount: 50.00,
        buyer_handle: 'card_collector',
        response_due_at: '2026-12-25 18:00:00'
      }
    ];

    const { findings } = evaluateAttentionRules({
      items,
      sales,
      opsOrders,
      opsCases,
      opsRecons,
      opsTablesAvailable: true,
      mode: 'd1_only',
      nowMs: NOW
    });

    const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    // 1. Unreconciled sale_fee_discrepancy
    const unrec = findings.find(f => f.fingerprint === 'sale:sale_fee_discrepancy:sale-2de0ad57-b973-4351-a37f-71937c9b1fd5');
    assert.ok(unrec, 'unreconciled sale finding must exist with stable fingerprint');
    assert.equal(uuidRegex.test(unrec.title), false, 'unreconciled title must not contain raw UUID');
    assert.ok(unrec.title.includes('OP-260902-2BED'));
    assert.ok(unrec.title.includes('TSUKIGLASS'));
    assert.ok(unrec.title.includes('2026-09-14'));
    assert.equal(unrec.evidence.sku, 'OP-260902-2BED');
    assert.equal(unrec.evidence.item_name, 'TSUKIGLASS Premium Japanese Whisky Smoker Kit');
    assert.equal(unrec.evidence.ebay_listing_id, '336799999001');
    assert.equal(unrec.evidence.gross_sale_price, 37.21);
    assert.equal(unrec.evidence.platform, 'eBay');
    assert.equal(unrec.evidence.buyer_handle, 'whisky_buyer_1');
    assert.equal(unrec.evidence.image_url, 'https://i.ebayimg.com/images/g/whisky/s-l500.jpg');
    assert.equal(unrec.evidence.sale_id, 'sale-2de0ad57-b973-4351-a37f-71937c9b1fd5');

    // 2. Drift sale_fee_discrepancy
    const drift = findings.find(f => f.fingerprint === 'sale:sale_fee_discrepancy:sale-99999999-aaaa-bbbb-cccc-111111111111');
    assert.ok(drift, 'drift sale finding must exist with stable fingerprint');
    assert.equal(uuidRegex.test(drift.title), false, 'drift title must not contain raw UUID');
    assert.ok(drift.title.includes('OP-260820-DRFT'));
    assert.ok(drift.title.includes('2026-10-01'), 'drift title must include sale date');
    assert.equal(drift.title.includes('card_collector'), false, 'drift title must not contain buyer handle');
    assert.equal(drift.title.includes('16-15575-99999'), false, 'order ID stays in evidence chips, not title');
    assert.equal(drift.evidence.ebay_order_id, '16-15575-99999');
    assert.equal(drift.evidence.sku, 'OP-260820-DRFT');
    assert.equal(drift.evidence.item_name, 'Vintage Signed Baseball Card Display');
    assert.equal(drift.evidence.gross_sale_price, 50);
    assert.equal(drift.evidence.platform, 'eBay');
    assert.equal(drift.evidence.buyer_handle, 'card_collector');
    assert.equal(drift.evidence.image_url, 'https://i.ebayimg.com/images/g/drift/s-l500.jpg');

    // 3. Unmatched eBay order
    const unm = findings.find(f => f.fingerprint === 'order:unmatched_ebay_order:16-15575-24840');
    assert.ok(unm, 'unmatched order finding must exist with stable fingerprint');
    assert.ok(unm.title.includes('Vintage Magic Holetite Pencil'));
    assert.ok(unm.title.includes('$8.00'));
    assert.equal(unm.evidence.title_snapshot, 'Vintage Magic Holetite Pencil Buttonhole Trick');
    assert.equal(unm.evidence.ebay_listing_id, '336788888123');
    assert.equal(unm.evidence.buyer_handle, 'magic_fan');
    assert.equal(unm.evidence.gross_item_amount, 8);
    assert.ok(unm.evidence.order_created_at, 'order_created_at must be included');

    // 4. Open return/cancel case
    const openCase = findings.find(f => f.rule === ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION);
    assert.ok(openCase);
    assert.ok(openCase.title.includes('OP-260820-DRFT'));
    assert.equal(openCase.evidence.sku, 'OP-260820-DRFT');
    assert.equal(openCase.evidence.item_name, 'Vintage Signed Baseball Card Display');
    assert.equal(openCase.evidence.image_url, 'https://i.ebayimg.com/images/g/drift/s-l500.jpg');

    // 5. getAttentionQueue hydrates top-level image_url
    const db = createMockDb({
      auction_items: items,
      attention_items: [{
        id: 'att-whisky',
        user_id: 'u1',
        rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY,
        severity: 'warning',
        fingerprint: unrec.fingerprint,
        item_id: 'item-whisky',
        title: unrec.title,
        evidence_json: JSON.stringify(unrec.evidence),
        status: 'open',
        first_seen_at: '2026-12-20 00:00:00',
        last_seen_at: '2026-12-20 00:00:00',
        occurrence_count: 3
      }]
    });
    const queue = await getAttentionQueue(db, 'u1', { status: 'open' });
    assert.equal(queue.items[0].image_url, 'https://i.ebayimg.com/images/g/whisky/s-l500.jpg');
    assert.equal(queue.items[0].sku, 'OP-260902-2BED');
    assert.equal(queue.items[0].item_name, 'TSUKIGLASS Premium Japanese Whisky Smoker Kit');
    assert.equal(queue.items[0].occurrence_count, 3);
  });

  it('resolves snapshot fallback images and populates image_url and ebay_listing_id across grouped and single rules', () => {
    // 1. resolvePrimaryImageUrl snapshot fallback variants
    assert.equal(
      resolvePrimaryImageUrl({ id: 'a' }, JSON.stringify({ image_urls: { cover: 'ebayimg:/images/g/ABC123xyz' } })),
      'https://i.ebayimg.com/images/g/ABC123xyz/s-l1600.jpg'
    );
    assert.equal(
      resolvePrimaryImageUrl({ id: 'b' }, { image_urls: { ordered: ['https://i.ebayimg.com/images/g/ORD/s-l1600.jpg'] } }),
      'https://i.ebayimg.com/images/g/ORD/s-l1600.jpg'
    );
    assert.equal(
      resolvePrimaryImageUrl({ id: 'c' }, { image_urls: ['http://i.ebayimg.com/images/g/ARR/s-l800.jpg'] }),
      'https://i.ebayimg.com/images/g/ARR/s-l800.jpg'
    );
    assert.equal(
      resolvePrimaryImageUrl({ id: 'd', image_url: 'https://i.ebayimg.com/images/g/DIRECT/s-l500.jpg' }, { image_urls: ['https://i.ebayimg.com/images/g/SNAP/s-l500.jpg'] }),
      'https://i.ebayimg.com/images/g/DIRECT/s-l500.jpg'
    );

    // 2. All grouped rules + representative single-item rules emit image_url and ebay_listing_id
    const items = [
      {
        id: 'it-180', user_id: 'u1', sku: 'OP-180', item_name: 'Aged 180 Item', status: 'Listed',
        ebay_listing_id: '336700000180', date_listed: '2026-04-01', current_list_price: 45,
        true_total_cost: 20, unit_price: 20, authenticator: 'JSA', cert_number: '', cert_verified: 0,
        attributes: JSON.stringify({ ebay_description: 'Short desc' })
      },
      {
        id: 'it-90', user_id: 'u1', sku: 'OP-090', item_name: 'Aged 90 Item', status: 'Listed',
        ebay_listing_id: '336700000090', date_listed: '2026-08-15', current_list_price: 30,
        true_total_cost: 25, unit_price: 25, floor_price: 40, storage_location: '',
        image_url: 'https://i.ebayimg.com/images/g/IMG90/s-l500.jpg',
        attributes: '{}'
      },
      {
        id: 'it-unlisted', user_id: 'u1', sku: 'OP-UNL', item_name: 'No Listing ID Item', status: 'Listed',
        ebay_listing_id: null, date_listed: '2026-12-01', current_list_price: 28,
        true_total_cost: 10, unit_price: 10, image_url: 'https://i.ebayimg.com/images/g/UNL/s-l500.jpg',
        attributes: '{}'
      }
    ];
    const syncSnapshots = [
      {
        item_id: 'it-180',
        ebay_snapshot_json: JSON.stringify({
          image_urls: { cover: 'ebayimg:/images/g/SNAP180', ordered: ['ebayimg:/images/g/SNAP180'] },
          description: '<p>Full eBay description</p>'
        })
      }
    ];

    const { findings } = evaluateAttentionRules({
      items,
      syncSnapshots,
      compSnapshots: [],
      compsTablesAvailable: true,
      mode: 'd1_only',
      nowMs: NOW
    });

    const groupedRules = [
      ATTENTION_RULES.MISSING_PACKAGE_WEIGHT_DIMS,
      ATTENTION_RULES.MISSING_STORAGE_LOCATION,
      ATTENTION_RULES.AGING_LISTED_180D,
      ATTENTION_RULES.AGING_LISTED_90D,
      ATTENTION_RULES.COMP_SNAPSHOT_STALE,
      ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE
    ];
    for (const r of groupedRules) {
      const f = findings.find(x => x.rule === r);
      assert.ok(f, `expected finding for ${r}`);
      assert.ok(Array.isArray(f.evidence.items) && f.evidence.items.length > 0, `${r} must have items[]`);
      for (const row of f.evidence.items) {
        assert.ok('image_url' in row, `${r} item must include image_url key`);
        assert.ok('ebay_listing_id' in row, `${r} item must include ebay_listing_id key`);
        if (row.item_id === 'it-180') {
          assert.equal(row.image_url, 'https://i.ebayimg.com/images/g/SNAP180/s-l1600.jpg');
          assert.equal(row.ebay_listing_id, '336700000180');
        }
        if (row.item_id === 'it-90') {
          assert.equal(row.image_url, 'https://i.ebayimg.com/images/g/IMG90/s-l500.jpg');
          assert.equal(row.ebay_listing_id, '336700000090');
        }
        if (row.item_id === 'it-unlisted') {
          assert.equal(row.ebay_listing_id, null);
        }
      }
    }

    const pbf = findings.find(x => x.rule === ATTENTION_RULES.PRICE_BELOW_FLOOR);
    assert.ok(pbf);
    assert.equal(pbf.evidence.image_url, 'https://i.ebayimg.com/images/g/IMG90/s-l500.jpg');
    assert.equal(pbf.evidence.ebay_listing_id, '336700000090');

    // 3. attentionHelpers: redundant key filtering and eBay SKU link URL validation
    const agedEntries = formatEvidenceEntries({
      grouped: true,
      threshold_days: 180,
      count: 6,
      items: [],
      clears_when: 'Review'
    });
    assert.deepEqual(agedEntries, [], 'threshold_days and count must be omitted');

    const singleWithHeader = formatEvidenceEntries(
      { sku: 'OP-090', item_name: 'Aged 90 Item', price: 30, floor: 40, threshold_days: 90, count: 1 },
      { skipHeaderDuplicates: true }
    );
    assert.deepEqual(singleWithHeader.map(e => e.key), ['price', 'floor']);

    assert.equal(getEbayItemUrl('336700000180'), 'https://www.ebay.com/itm/336700000180');
    assert.equal(getEbayItemUrl('  336700000180  '), 'https://www.ebay.com/itm/336700000180');
    assert.equal(getEbayItemUrl(null), null);
    assert.equal(getEbayItemUrl(''), null);
    assert.equal(getEbayItemUrl('not-an-id'), null);
    assert.equal(getEbayItemUrl('123'), null);
  });

  it('contains zero em dashes across all Recommendation #2 files', () => {
    const files = [
      'functions/utils/attentionEngine.js',
      'functions/api/attention.js',
      'src/utils/attentionHelpers.js',
      'src/components/AttentionView.jsx'
    ];
    for (const f of files) {
      const content = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${f} must not contain em dashes`);
    }
  });
});
