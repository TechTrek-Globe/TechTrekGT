import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ATTENTION_RULES,
  STORE_REPORT_RULES,
  evaluateAttentionRules,
  runAttentionDetection,
  getAttentionQueue
} from '../functions/utils/attentionEngine.js';
import { repairStaleSoldListingStatus } from '../functions/utils/soldReconciliation.js';
import { compactReconcileDiffPayload } from '../functions/api/ebay/reconcile-inventory.js';
import { formatEvidenceEntries, resolveAttentionOpenTarget } from '../src/utils/attentionHelpers.js';

function createSqliteLikeDb(seed = {}) {
  const tables = {
    auction_items: (seed.auction_items || []).map(r => ({ ...r })),
    auction_sales: (seed.auction_sales || []).map(r => ({ ...r })),
    outpost_sync_settings: (seed.outpost_sync_settings || []).map(r => ({ ...r })),
    sync_reconcile_runs: (seed.sync_reconcile_runs || []).map(r => ({ ...r })),
    sync_reconcile_items: (seed.sync_reconcile_items || []).map(r => ({ ...r })),
    ebay_oauth_tokens: (seed.ebay_oauth_tokens || []).map(r => ({ ...r })),
    attention_items: (seed.attention_items || []).map(r => ({ ...r })),
    detection_runs: (seed.detection_runs || []).map(r => ({ ...r })),
    sync_audit: (seed.sync_audit || []).map(r => ({ ...r })),
    ebay_sync_snapshots: (seed.ebay_sync_snapshots || []).map(r => ({ ...r }))
  };
  const nowSql = () => new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');

  function runStmt(sql, binds = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT i\.id, i\.sku, i\.item_name, i\.status, i\.listing_status, i\.ebay_listing_id, s\.id AS sale_id, s\.ebay_order_id FROM auction_items i INNER JOIN auction_sales s/i.test(q)) {
      const userId = binds[0];
      const out = [];
      for (const it of tables.auction_items) {
        if (it.user_id !== userId) continue;
        if (it.status !== 'Sold') continue;
        if (String(it.listing_status || '').trim().toLowerCase() !== 'active') continue;
        const sale = tables.auction_sales.find(s => s.item_id === it.id && s.user_id === userId);
        if (!sale) continue;
        out.push({
          id: it.id,
          sku: it.sku,
          item_name: it.item_name,
          status: it.status,
          listing_status: it.listing_status,
          ebay_listing_id: it.ebay_listing_id,
          sale_id: sale.id,
          ebay_order_id: sale.ebay_order_id || null
        });
      }
      return { results: out, meta: { changes: 0 } };
    }

    if (/^UPDATE auction_items SET listing_status = 'Sold'/i.test(q)) {
      const [itemId, userId] = binds;
      let changes = 0;
      for (const it of tables.auction_items) {
        if (it.id === itemId && it.user_id === userId && it.status === 'Sold' && String(it.listing_status || '').trim().toLowerCase() === 'active') {
          it.listing_status = 'Sold';
          it.updated_at = nowSql();
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    if (/^INSERT INTO sync_audit/i.test(q)) {
      const colMatch = q.match(/^INSERT INTO sync_audit \(([^)]+)\)/i);
      const cols = colMatch ? colMatch[1].split(',').map(c => c.trim()) : [];
      const row = {};
      let bi = 0;
      for (const col of cols) {
        const valToken = col;
        row[valToken] = binds[bi++];
      }
      row.created_at = row.created_at || nowSql();
      tables.sync_audit.push(row);
      return { results: [], meta: { changes: 1 } };
    }

    if (/^SELECT \* FROM auction_items WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT id, sku, item_name, ebay_listing_id, status, listing_status/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM auction_sales WHERE user_id = \?$/i.test(q)) {
      return { results: tables.auction_sales.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM outpost_sync_settings WHERE user_id = \?$/i.test(q)) {
      return { results: tables.outpost_sync_settings.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM sync_reconcile_runs WHERE user_id = \?/i.test(q)) {
      const rows = tables.sync_reconcile_runs.filter(r => r.user_id === binds[0]);
      return { results: rows.slice(0, 1).map(r => ({ ...r })) };
    }
    if (/^SELECT id, completed_at, started_at, conflict_count, error_count FROM sync_reconcile_runs/i.test(q)) {
      const rows = tables.sync_reconcile_runs.filter(r => r.user_id === binds[0]);
      return { results: rows.slice(0, 1).map(r => ({ ...r })) };
    }
    if (/^SELECT item_id, sku_snapshot, title_snapshot, ebay_listing_id, outcome, diff_json/i.test(q)) {
      return { results: tables.sync_reconcile_items.filter(r => r.run_id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT user_id, ebay_user_id, ebay_username, refresh_token_exp FROM ebay_oauth_tokens/i.test(q)) {
      return { results: tables.ebay_oauth_tokens.filter(r => r.user_id === binds[0]).slice(0, 1) };
    }
    if (/^SELECT \* FROM attention_items WHERE user_id = \?/i.test(q)) {
      return { results: tables.attention_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM detection_runs WHERE user_id = \?/i.test(q)) {
      return { results: tables.detection_runs.filter(r => r.user_id === binds[0]).slice(-1).map(r => ({ ...r })) };
    }
    if (/^SELECT item_id, ebay_snapshot_json FROM ebay_sync_snapshots WHERE user_id = \?$/i.test(q)) {
      return { results: tables.ebay_sync_snapshots.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^INSERT INTO attention_items/i.test(q)) {
      const [id, user_id, rule, severity, fingerprint, item_id, title, evidence_json] = binds;
      tables.attention_items.push({
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json,
        status: 'open',
        first_seen_at: nowSql(),
        last_seen_at: nowSql(),
        occurrence_count: 1,
        snoozed_until: null,
        dismissed_reason: null,
        dismissed_by: null,
        resolved_at: null,
        resolution_evidence: null,
        created_at: nowSql(),
        updated_at: nowSql()
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE attention_items SET severity = \?, title = \?, item_id = \?, evidence_json = \?, first_seen_at = datetime\('now'\), last_seen_at = datetime\('now'\), occurrence_count = 1/i.test(q)) {
      const [severity, title, item_id, evidence_json, id, userId] = binds;
      for (const r of tables.attention_items) {
        if (r.id === id && r.user_id === userId) {
          r.severity = severity;
          r.title = title;
          r.item_id = item_id;
          r.evidence_json = evidence_json;
          r.occurrence_count = 1;
          r.first_seen_at = nowSql();
          r.last_seen_at = nowSql();
          r.updated_at = nowSql();
        }
      }
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE attention_items SET severity = \?, title = \?, item_id = \?, evidence_json = \?, last_seen_at = datetime\('now'\), occurrence_count = occurrence_count \+ 1/i.test(q)) {
      const [severity, title, item_id, evidence_json, id, userId] = binds;
      for (const r of tables.attention_items) {
        if (r.id === id && r.user_id === userId) {
          r.severity = severity;
          r.title = title;
          r.item_id = item_id;
          r.evidence_json = evidence_json;
          r.occurrence_count += 1;
          r.last_seen_at = nowSql();
          r.updated_at = nowSql();
        }
      }
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE attention_items SET status = 'resolved'/i.test(q)) {
      const [resolution_evidence, id, userId] = binds;
      for (const r of tables.attention_items) {
        if (r.id === id && r.user_id === userId) {
          r.status = 'resolved';
          r.snoozed_until = null;
          r.resolved_at = nowSql();
          r.resolution_evidence = resolution_evidence;
          r.updated_at = nowSql();
        }
      }
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO detection_runs/i.test(q)) {
      tables.detection_runs.push({ id: binds[0], user_id: binds[1], started_at: nowSql(), completed_at: nowSql() });
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE attention_items SET status = 'open'/i.test(q) && /snoozed_until/i.test(q)) {
      return { results: [], meta: { changes: 0 } };
    }
    return { results: [], meta: { changes: 0 } };
  }

  return {
    _tables: tables,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async all() {
          return runStmt(sql, bound);
        },
        async first() {
          const r = runStmt(sql, bound);
          return r.results?.[0] || null;
        },
        async run() {
          return runStmt(sql, bound);
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        out.push(await s.all());
      }
      return out;
    }
  };
}

describe('Outpost Attention Cleanup & Auto-Repair (Dec 29, 2026)', () => {
  it('auto-repairs stale listing_status on Sold item when live_ebay_active is false, writes audit without buyer PII, and resolves warning as auto-repaired', async () => {
    const db = createSqliteLikeDb({
      auction_items: [{
        id: 'item-unfx',
        user_id: 'u1',
        sku: 'OP-260902-UNFX',
        item_name: 'SMALLDQ Soap Dispenser',
        status: 'Sold',
        listing_status: 'Active',
        ebay_listing_id: '336903826806',
        current_list_price: 39.99,
        true_total_cost: 18.49
      }],
      auction_sales: [{
        id: 'sale-unfx',
        user_id: 'u1',
        item_id: 'item-unfx',
        ebay_order_id: '09-15449-38224',
        buyer_handle: 'secret_buyer_123',
        gross_sale_price: 39.99
      }],
      attention_items: [{
        id: 'att-unfx',
        user_id: 'u1',
        rule: ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE,
        severity: 'warning',
        fingerprint: `item:${ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE}:item-unfx`,
        item_id: 'item-unfx',
        title: 'OP-260902-UNFX: Sold in Outpost with stale local eBay listing status "Active"',
        evidence_json: JSON.stringify({ sku: 'OP-260902-UNFX', live_ebay_active: false }),
        status: 'open',
        occurrence_count: 2
      }]
    });

    const canonical = { activeListings: [{ listing_id: '999999999999', status: 'ACTIVE' }], rawByListingId: new Map(), rawBySku: new Map() };
    const repair = await repairStaleSoldListingStatus({ DB: db }, 'u1', {
      actor: 'system_job',
      preloadedCanonical: canonical,
      route: 'cron:sync_all'
    });

    assert.equal(repair.repaired, 1);
    assert.deepEqual(repair.repaired_skus, ['OP-260902-UNFX']);
    assert.equal(db._tables.auction_items[0].listing_status, 'Sold');

    // Audit row has SKU, old value, new value, order ID, zero buyer PII
    const auditRows = db._tables.sync_audit;
    assert.equal(auditRows.length, 1);
    const audJson = JSON.stringify(auditRows[0]);
    assert.ok(audJson.includes('OP-260902-UNFX'));
    assert.ok(audJson.includes('Active'));
    assert.ok(audJson.includes('Sold'));
    assert.ok(audJson.includes('09-15449-38224'));
    assert.equal(audJson.includes('secret_buyer_123'), false);

    // Detection run resolves warning with resolution_evidence.cleared_reason = 'auto-repaired'
    await runAttentionDetection({ DB: db }, 'u1', {
      trigger: 'manual',
      actor: 'system_job',
      mode: 'full',
      preloadedCanonical: canonical,
      preloadedQuota: { used: 0, remaining: 100, daily_limit: 100 },
      autoRepairedItemIds: repair.repaired_item_ids
    });

    const att = db._tables.attention_items[0];
    assert.equal(att.status, 'resolved');
    const resEv = JSON.parse(att.resolution_evidence);
    assert.equal(resEv.cleared_reason, 'auto-repaired');
    assert.equal(resEv.auto_repaired, true);
  });

  it('skips auto-repair when live_ebay_active is true or unknown (canonical unavailable)', async () => {
    const db = createSqliteLikeDb({
      auction_items: [{
        id: 'item-live',
        user_id: 'u1',
        sku: 'OP-LIVE-001',
        item_name: 'Still Live Item',
        status: 'Sold',
        listing_status: 'Active',
        ebay_listing_id: '336903826806'
      }],
      auction_sales: [{
        id: 'sale-live',
        user_id: 'u1',
        item_id: 'item-live',
        ebay_order_id: '09-11111-22222'
      }]
    });

    // Case 1: canonical unavailable (unknown)
    const unknownRes = await repairStaleSoldListingStatus({ DB: db }, 'u1', {
      preloadedCanonical: null
    });
    assert.equal(unknownRes.repaired, 0);
    assert.equal(db._tables.auction_items[0].listing_status, 'Active');

    // Case 2: listing IS live on eBay
    const liveRes = await repairStaleSoldListingStatus({ DB: db }, 'u1', {
      preloadedCanonical: {
        activeListings: [{ listing_id: '336903826806', status: 'ACTIVE' }]
      }
    });
    assert.equal(liveRes.repaired, 0);
    assert.equal(liveRes.skipped_live, 1);
    assert.equal(db._tables.auction_items[0].listing_status, 'Active');
    assert.equal(db._tables.sync_audit.length, 0);

    // Detection still fires critical SOLD_OUTPOST_ACTIVE_EBAY warning
    const evalOut = evaluateAttentionRules({
      items: db._tables.auction_items,
      sales: db._tables.auction_sales,
      canonical: {
        activeListings: [{ listing_id: '336903826806', status: 'ACTIVE', title: 'Still Live Item', price: 25 }],
        rawByListingId: new Map(),
        rawBySku: new Map()
      },
      mode: 'full'
    });
    assert.ok(evalOut.findings.some(f => f.rule === ATTENTION_RULES.SOLD_OUTPOST_ACTIVE_EBAY));
  });

  it('names SKU, field, local value, eBay value, and resets seen count on evidence change for reconcile conflicts (never count-only)', async () => {
    // compactReconcileDiffPayload preserves conflict values
    const compacted = compactReconcileDiffPayload({
      outcome: 'conflict',
      three_way_fields: [{
        field: 'condition',
        outcome: 'conflict',
        outpost_moved: true,
        ebay_moved: true,
        outpost_value: 'EXCELLENT',
        ebay_value: 'NEW'
      }]
    });
    assert.equal(compacted.three_way_fields[0].outpost_value, 'EXCELLENT');
    assert.equal(compacted.three_way_fields[0].ebay_value, 'NEW');

    const db = createSqliteLikeDb({
      auction_items: [{
        id: 'item-pg6l',
        user_id: 'u1',
        sku: 'OP-261116-PG6L',
        item_name: 'Cheech Marin & Tommy Chong Signed Photo',
        status: 'Listed',
        item_condition: 'Excellent',
        ebay_listing_id: '336944967567'
      }],
      sync_reconcile_runs: [{
        id: 'rec_001',
        user_id: 'u1',
        conflict_count: 1,
        error_count: 0,
        started_at: '2026-12-29 20:00:00',
        completed_at: '2026-12-29 20:01:00'
      }],
      sync_reconcile_items: [{
        id: 'ri_1',
        run_id: 'rec_001',
        user_id: 'u1',
        item_id: 'item-pg6l',
        sku_snapshot: 'OP-261116-PG6L',
        title_snapshot: 'Cheech Marin & Tommy Chong Signed Photo',
        ebay_listing_id: '336944967567',
        outcome: 'conflict',
        diff_json: JSON.stringify({
          field_summary: { conflict_fields: ['condition'] },
          three_way_fields: [{
            field: 'condition',
            outcome: 'conflict',
            outpost_value: 'EXCELLENT',
            ebay_value: '',
            ebay_len: 0
          }]
        })
      }],
      // Legacy count-only card seen 141x
      attention_items: [{
        id: 'att-rec',
        user_id: 'u1',
        rule: ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR,
        severity: 'critical',
        fingerprint: `pipeline:${ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR}`,
        item_id: null,
        title: 'Latest Reconcile run has 1 conflict(s) and 0 error(s)',
        evidence_json: JSON.stringify({ run_id: 'rec_000', conflict_count: 1, error_count: 0 }),
        status: 'open',
        occurrence_count: 141
      }]
    });

    await runAttentionDetection({ DB: db }, 'u1', {
      trigger: 'manual',
      actor: 'system_job',
      mode: 'd1_only',
      preloadedQuota: { used: 0, remaining: 100, daily_limit: 100 }
    });

    const card = db._tables.attention_items[0];
    assert.ok(card.title.includes('OP-261116-PG6L'), 'title must name first conflicted SKU');
    assert.ok(card.title.includes('condition'), 'title must name conflicted field');
    assert.equal(/Latest Reconcile run has \d+ conflict/i.test(card.title), false, 'never count-only title');
    assert.equal(card.occurrence_count, 1, 'seen count must reset from 141 to 1 on evidence change');
    const ev = JSON.parse(card.evidence_json);
    assert.equal(ev.conflict_details.length, 1);
    assert.equal(ev.conflict_details[0].sku, 'OP-261116-PG6L');
    assert.equal(ev.conflict_details[0].field, 'condition');
    assert.equal(ev.conflict_details[0].local_value, 'EXCELLENT');
    assert.equal(ev.conflict_details[0].ebay_value, '(blank)');
    assert.equal(resolveAttentionOpenTarget(ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR, ev.conflict_details[0]).tab, 'listing');
    assert.equal(formatEvidenceEntries(ev).some(e => e.key === 'conflict_details'), false);

    // Next identical run increments seen count from 1 -> 2
    await runAttentionDetection({ DB: db }, 'u1', {
      trigger: 'manual',
      actor: 'system_job',
      mode: 'd1_only',
      preloadedQuota: { used: 0, remaining: 100, daily_limit: 100 }
    });
    assert.equal(db._tables.attention_items[0].occurrence_count, 2);
  });

  it('restores actionable tiers in open queue & badge while isolating passive info rows in store_reports', async () => {
    const db = createSqliteLikeDb({
      attention_items: [
        { id: 'c1', user_id: 'u1', rule: ATTENTION_RULES.RECONCILE_CONFLICT_OR_ERROR, severity: 'critical', status: 'open', fingerprint: 'p:rec', title: 'OP-1: Reconcile conflict on condition', evidence_json: '{}' },
        { id: 'w1', user_id: 'u1', rule: ATTENTION_RULES.STATUS_MISMATCH_SOLD_ACTIVE, severity: 'warning', status: 'open', fingerprint: 'i:sm', title: 'OP-2: Sold warning', evidence_json: '{}' },
        { id: 'i1', user_id: 'u1', rule: ATTENTION_RULES.AGING_LISTED_180D, severity: 'info', status: 'open', fingerprint: 'g:180', title: '1 Listed item(s) aged over 180 days', evidence_json: JSON.stringify({ grouped: true, count: 1, items: [{ item_id: 'a1' }] }) },
        { id: 'i2', user_id: 'u1', rule: ATTENTION_RULES.AGING_LISTED_90D, severity: 'info', status: 'open', fingerprint: 'g:90', title: '18 Listed item(s) aged 91 to 180 days', evidence_json: JSON.stringify({ grouped: true, count: 18, items: [] }) },
        { id: 'i3', user_id: 'u1', rule: ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE, severity: 'info', status: 'open', fingerprint: 'g:spec', title: '4 Listed item(s) have incomplete listing specifics', evidence_json: JSON.stringify({ grouped: true, count: 4, items: [] }) },
        { id: 'i4', user_id: 'u1', rule: ATTENTION_RULES.PRICE_BELOW_MARKET, severity: 'info', status: 'open', fingerprint: 'g:below', title: '19 Listed item(s) priced below market comps (<-20%)', evidence_json: JSON.stringify({ grouped: true, count: 19, items: [] }) },
        { id: 'i5', user_id: 'u1', rule: ATTENTION_RULES.PRICE_ABOVE_MARKET, severity: 'info', status: 'open', fingerprint: 'i:above1', item_id: 'a5', title: 'OP-SR2B: above', evidence_json: JSON.stringify({ sku: 'OP-SR2B' }) },
        { id: 'i6', user_id: 'u1', rule: ATTENTION_RULES.PRICE_ABOVE_MARKET, severity: 'info', status: 'open', fingerprint: 'i:above2', item_id: 'a6', title: 'OP-MGUP: above', evidence_json: JSON.stringify({ sku: 'OP-MGUP' }) },
        { id: 'p1', user_id: 'u1', rule: ATTENTION_RULES.MISSING_STORAGE_LOCATION, severity: 'info', status: 'open', fingerprint: 'g:stor', title: '2 Listed item(s) missing storage location', evidence_json: JSON.stringify({ grouped: true, count: 2, items: [] }) }
      ]
    });

    const queue = await getAttentionQueue(db, 'u1', { status: 'open' });
    assert.equal(queue.items.length, 8, 'open queue must include critical + warning + actionable');
    assert.ok(queue.items.every(i => ['critical', 'warning', 'actionable'].includes(i.tier)));
    assert.equal(queue.counts.open_total, 8);
    assert.equal(queue.counts.critical, 1);
    assert.equal(queue.counts.warning, 1);
    assert.equal(queue.counts.actionable, 6);
    assert.equal(queue.counts.info, 1);
    assert.equal(queue.counts.store_reports_count, 1);
    assert.equal(queue.store_reports.length, 1);
    for (const rep of queue.store_reports) {
      assert.ok(STORE_REPORT_RULES.has(rep.rule));
      assert.ok(rep.report_basis, 'each store report row must carry plain-English basis');
    }

    // Verify AppLayout badge source delegates to canonical selector counting critical + warning + actionable
    const appLayoutSrc = fs.readFileSync('src/components/AppLayout.jsx', 'utf8');
    const canonicalSrc = fs.readFileSync('src/utils/canonicalMetrics.js', 'utf8');
    assert.match(appLayoutSrc, /selectAttentionCounts\(inventoryCtx\?\.attentionSummary\)/);
    assert.match(canonicalSrc, /actionableTotal:\s*critical \+ warning \+ actionable/);
  });
});
