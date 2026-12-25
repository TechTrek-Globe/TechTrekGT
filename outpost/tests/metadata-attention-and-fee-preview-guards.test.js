import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { runAttentionDetection, evaluateAttentionRules, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import {
  pullEbayOperations,
  previewFeeReconciliation,
  getOperationsSummary,
  getOperationsPayoutsAndFees,
  isSaleFeeDrifted,
  isZeroTransactionOrEmptyRecon
} from '../functions/utils/ebayOperations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-guard-test-1';
const SECRET = 'test-guard-secret-32-bytes-long!!';
const MUSE_KEY = 'muse-guard-test-key';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') results.push(await stmt.all());
        else if (typeof stmt.run === 'function') results.push(await stmt.run());
      }
      return results;
    },
    prepare(sql) {
      let boundParams = [];
      return {
        bind(...params) {
          boundParams = params;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...boundParams) || null;
        },
        async all() {
          return { results: db.prepare(sql).all(...boundParams) };
        },
        async run() {
          const info = db.prepare(sql).run(...boundParams);
          return { success: true, meta: { changes: info.changes } };
        }
      };
    }
  };
}

function museHeaders(extra = {}) {
  return {
    Authorization: `Bearer ${MUSE_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

describe('Outpost Metadata Persistence, Attention Alignment & Fee Preview/Window Guards', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version)
      VALUES (?, 'guards@techtrekgt.com', 'hash', 'Guard Owner', 'Active', 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
      VALUES ('inv-g1', ?, 'INV-G1', 100, '2026-06-01')
    `).run(USER_ID);
    const encAccess = await encryptToken('mock-guard-access-token', SECRET);
    const encRefresh = await encryptToken('mock-guard-refresh-token', SECRET);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-g1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
    `).run(USER_ID, encAccess, encRefresh, 'https://api.ebay.com/oauth/api_scope/sell.finances');
    db._raw.prepare(`
      INSERT INTO outpost_sync_settings (user_id, last_ebay_sync_at)
      VALUES (?, '2026-12-01 10:00:00')
    `).run(USER_ID);
    env = {
      DB: db,
      JWT_SECRET: SECRET,
      TOKEN_ENCRYPTION_KEY: SECRET,
      MUSE_API_KEY: MUSE_KEY,
      MUSE_OWNER_USER_ID: USER_ID
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('PUT /api/v1/items/:id persists top-level ebay_description, ebay_aspects, category_id, validates bad types with 400, and reads back on GET :id and GET list', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
        unit_price, true_total_cost, current_list_price, platform, attributes
      ) VALUES (
        'item-meta-1', ?, 'inv-g1', 'Sammy Sosa Signed Jersey', 'OP-SOSA-01', 'Listed', '336900111222',
        120, 125, 299.99, 'eBay', ?
      )
    `).run(USER_ID, JSON.stringify({ ebay_title: 'Sammy Sosa Chicago Cubs Autographed Custom Jersey JSA COA Authenticated' }));

    // Reject array ebay_aspects with HTTP 400
    const badAspectsRes = await worker.fetch(
      new Request('https://techtrekgt.com/outpost/api/v1/items/item-meta-1', {
        method: 'PUT',
        headers: museHeaders(),
        body: JSON.stringify({ ebay_aspects: ['not-an-object'] })
      }),
      env
    );
    assert.equal(badAspectsRes.status, 400);

    // Reject non-array ebay_aspects_required with HTTP 400
    const badReqRes = await worker.fetch(
      new Request('https://techtrekgt.com/outpost/api/v1/items/item-meta-1', {
        method: 'PUT',
        headers: museHeaders(),
        body: JSON.stringify({ ebay_aspects_required: 'Player' })
      }),
      env
    );
    assert.equal(badReqRes.status, 400);

    const longDesc = '<p>' + 'Authentic signed Chicago Cubs jersey with JSA certification and full hologram documentation. '.repeat(4) + '</p>';
    const aspects = {
      'Player/Athlete': ['Sammy Sosa'],
      Team: ['Chicago Cubs'],
      Sport: ['Baseball'],
      'Autograph Authentication': ['JSA'],
      Original: ['Original'],
      Signed: ['Yes'],
      Product: ['Jersey'],
      Size: ['XL']
    };
    const putRes = await worker.fetch(
      new Request('https://techtrekgt.com/outpost/api/v1/items/item-meta-1', {
        method: 'PUT',
        headers: museHeaders(),
        body: JSON.stringify({
          ebay_description: longDesc,
          category_id: '25386',
          category_path: 'Sports Mem > Autographs > Jerseys',
          ebay_aspects: aspects,
          ebay_aspects_required: ['Player/Athlete', 'Team', 'Sport'],
          ebay_aspects_schema_v: '2'
        })
      }),
      env
    );
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.category_id, '25386');
    assert.deepEqual(putBody.ebay_aspects, aspects);
    assert.equal(putBody.ebay_description, longDesc);

    // Readback via GET /api/v1/items/:id
    const getOneRes = await worker.fetch(
      new Request('https://techtrekgt.com/outpost/api/v1/items/item-meta-1', {
        method: 'GET',
        headers: { Authorization: `Bearer ${MUSE_KEY}` }
      }),
      env
    );
    assert.equal(getOneRes.status, 200);
    const getOneBody = await getOneRes.json();
    assert.equal(getOneBody.item.ebay_description, longDesc);
    assert.equal(getOneBody.item.category_id, '25386');
    assert.deepEqual(getOneBody.item.ebay_aspects, aspects);
    assert.deepEqual(getOneBody.item.ebay_aspects_required, ['Player/Athlete', 'Team', 'Sport']);
    assert.equal(getOneBody.item.ebay_aspects_schema_v, '2');

    // Readback via GET /api/v1/items
    const getListRes = await worker.fetch(
      new Request('https://techtrekgt.com/outpost/api/v1/items?limit=10', {
        method: 'GET',
        headers: { Authorization: `Bearer ${MUSE_KEY}` }
      }),
      env
    );
    assert.equal(getListRes.status, 200);
    const getListBody = await getListRes.json();
    const listItem = getListBody.items.find(i => i.id === 'item-meta-1');
    assert.ok(listItem);
    assert.equal(listItem.ebay_description, longDesc);
    assert.equal(listItem.category_id, '25386');
    assert.deepEqual(listItem.ebay_aspects, aspects);
    assert.deepEqual(listItem.ebay_aspects_required, ['Player/Athlete', 'Team', 'Sport']);
    assert.equal(listItem.ebay_aspects_schema_v, '2');
  });

  it('clears outpost_description_empty_ebay_present on d1_only Attention run (with ebay_sync_snapshots present)', async () => {
    const descHtml = '<p>Complete buyer-facing description populated in Outpost attributes.</p>';
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
        unit_price, true_total_cost, current_list_price, platform, attributes
      ) VALUES (
        'item-desc-1', ?, 'inv-g1', 'Populated Desc Item', 'OP-DESC-1', 'Listed', '336900222333',
        20, 22, 60, 'eBay', ?
      )
    `).run(USER_ID, JSON.stringify({
      ebay_title: 'Populated Desc Item Autographed Baseball JSA Certified Collectibles',
      ebay_description: descHtml,
      category_id: '25386',
      ebay_aspects: { 'Player/Athlete': ['Test Player'] },
      ebay_aspects_required: ['Player/Athlete']
    }));

    db._raw.prepare(`
      INSERT INTO ebay_sync_snapshots (
        id, item_id, user_id, ebay_listing_id,
        outpost_snapshot_json, ebay_snapshot_json,
        outpost_field_hashes_json, ebay_field_hashes_json,
        outpost_hash, ebay_hash
      ) VALUES (
        'snap-desc-1', 'item-desc-1', ?, '336900222333',
        '{}', ?, '{}', '{}', 'oh1', 'eh1'
      )
    `).run(USER_ID, JSON.stringify({ description: '<p>eBay live description</p>' }));

    db._raw.prepare(`
      INSERT INTO attention_items (
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json, status
      ) VALUES (
        'att-desc-1', ?, ?, 'info', ?, 'item-desc-1',
        'OP-DESC-1: Outpost description empty while eBay has one', ?, 'open'
      )
    `).run(
      USER_ID,
      ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT,
      `item:${ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT}:item-desc-1`,
      JSON.stringify({ mode: 'per_item', item_id: 'item-desc-1' })
    );

    const res = await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', actor: 'muse_api' });
    assert.equal(res.subrequest_count, 0);

    const attRow = db._raw.prepare('SELECT status FROM attention_items WHERE id = ?').get('att-desc-1');
    assert.equal(attRow.status, 'resolved');
  });

  it('prunes cleared members from outpost_description_empty_ebay_present on d1_only run when syncSnapshots is empty', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
        unit_price, true_total_cost, current_list_price, platform, attributes
      ) VALUES
        ('item-p1', ?, 'inv-g1', 'Filled Item', 'OP-P1', 'Listed', '336900333111', 10, 10, 30, 'eBay', ?),
        ('item-p2', ?, 'inv-g1', 'Still Empty Item', 'OP-P2', 'Listed', '336900333222', 10, 10, 30, 'eBay', '{}')
    `).run(USER_ID, JSON.stringify({ ebay_description: '<p>Now populated</p>' }), USER_ID);

    db._raw.prepare(`
      INSERT INTO attention_items (
        id, user_id, rule, severity, fingerprint, item_id, title, evidence_json, status
      ) VALUES (
        'att-grp-desc', ?, ?, 'info', ?, NULL,
        '2 Listed item(s) have empty Outpost description while eBay has one', ?, 'open'
      )
    `).run(
      USER_ID,
      ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT,
      `group:${ATTENTION_RULES.OUTPOST_DESCRIPTION_EMPTY_EBAY_PRESENT}`,
      JSON.stringify({
        grouped: true,
        mode: 'grouped',
        count: 2,
        items: [
          { item_id: 'item-p1', sku: 'OP-P1', item_name: 'Filled Item' },
          { item_id: 'item-p2', sku: 'OP-P2', item_name: 'Still Empty Item' }
        ]
      })
    );

    await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', actor: 'muse_api' });

    const grp = db._raw.prepare('SELECT status, title, evidence_json FROM attention_items WHERE id = ?').get('att-grp-desc');
    assert.equal(grp.status, 'open');
    const ev = JSON.parse(grp.evidence_json);
    assert.equal(ev.count, 1);
    assert.equal(ev.items[0].item_id, 'item-p2');
    assert.ok(db._raw.prepare("SELECT 1 FROM sync_audit WHERE operation = 'attention_member_cleared'").get());
  });

  it('untargeted previewFeeReconciliation never proposes $0 overwrite for already-reconciled sale with 0 Finances transactions', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
        unit_price, true_total_cost, current_list_price, actual_sell_price, platform
      ) VALUES (
        'item-sosa-1', ?, 'inv-g1', 'Sammy Sosa Bat', 'OP-SOSA-BAT', 'Sold', '336900444555',
        100, 100, 300, 290, 'eBay'
      )
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee,
        net_proceeds, true_total_cost, net_profit, roi_pct, fee_reconciled_at
      ) VALUES (
        'sale-sosa-1', ?, 'item-sosa-1', '2026-07-15', 'eBay', '18-15201-90007',
        290.00, 15.00, 14.50,
        38.50, 0.00, 11.31,
        240.69, 100.00, 140.69, 1.4069, '2026-07-20 12:00:00'
      )
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee, total_ebay_fees,
        estimated_fees, fee_delta, reconciled_net_profit, finances_api_raw
      ) VALUES (
        'recon-sosa-1', 'sale-sosa-1', ?, '18-15201-90007',
        0, 0, 0, 0, 0, 0,
        38.50, -38.50, 179.19, ?
      )
    `).run(USER_ID, JSON.stringify({ version: '1.0', transaction_count: 0 }));

    assert.equal(isZeroTransactionOrEmptyRecon({
      final_value_fee: 0, regulatory_fee: 0, fr_promoted_listing_fee: 0,
      fr_payment_processing_fee: 0, shipping_label_cost: 0, total_ebay_fees: 0,
      fee_reconciled_at: '2026-07-20 12:00:00',
      finances_api_raw: JSON.stringify({ transaction_count: 0 })
    }), true);
    assert.equal(isSaleFeeDrifted({
      final_value_fee: 0, regulatory_fee: 0, shipping_label_cost: 0,
      platform_fees_amt: 38.50, actual_shipping_cost: 14.50,
      fee_reconciled_at: '2026-07-20 12:00:00',
      finances_api_raw: JSON.stringify({ transaction_count: 0 })
    }), false);

    const preview = await previewFeeReconciliation(env, USER_ID, 'muse_api', {});
    assert.equal(preview.count, 0);
    assert.equal(preview.candidates.length, 0);
    assert.equal(preview.skipped_zero_transaction_sales.length, 1);
    assert.equal(preview.skipped_zero_transaction_sales[0].sale_id, 'sale-sosa-1');
    assert.equal(preview.skipped_zero_transaction_sales[0].ebay_order_id, '18-15201-90007');
    assert.equal(preview.skipped_zero_transaction_sales[0].reason, 'no_finances_transactions_in_window');

    const summary = await getOperationsSummary(db, USER_ID);
    assert.equal(summary.counts.fee_drift_sales, 0);

    const payouts = await getOperationsPayoutsAndFees(db, USER_ID);
    assert.equal(payouts.summary.drifted_count, 0);

    const syncRow = db._raw.prepare('SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(syncRow.last_ebay_sync_at, '2026-12-01 10:00:00');
  });

  it('rolling-window pullEbayOperations does NOT overwrite already-reconciled older sale with partial in-window fee', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
        unit_price, true_total_cost, current_list_price, actual_sell_price, platform
      ) VALUES (
        'item-sosa-2', ?, 'inv-g1', 'Sammy Sosa Partial', 'OP-SOSA-2', 'Sold', '336900555666',
        100, 100, 300, 290, 'eBay'
      )
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee,
        net_proceeds, true_total_cost, net_profit, roi_pct, fee_reconciled_at
      ) VALUES (
        'sale-sosa-2', ?, 'item-sosa-2', '2026-07-01', 'eBay', '18-15201-90007',
        290.00, 15.00, 14.50,
        38.50, 0.00, 11.31,
        240.69, 100.00, 140.69, 1.4069, '2026-07-10 12:00:00'
      )
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee, total_ebay_fees,
        estimated_fees, fee_delta, reconciled_net_profit, finances_api_raw
      ) VALUES (
        'recon-sosa-2', 'sale-sosa-2', ?, '18-15201-90007',
        38.50, 11.31, 14.50, 0, 0, 64.31,
        38.50, 0, 140.69, ?
      )
    `).run(USER_ID, JSON.stringify({ version: '1.0', transaction_count: 3 }));

    // Mock eBay API: rolling 90d Finances returns only a late $11.31 promoted fee for the older order
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({
          transactions: [{
            transactionId: 'txn-ad-only-1',
            transactionType: 'NON_SALE_CHARGE',
            transactionDate: '2026-11-15T10:00:00.000Z',
            orderId: '18-15201-90007',
            feeType: 'AD_FEE',
            amount: { value: '11.31', currency: 'USD' },
            bookingEntry: 'DEBIT'
          }],
          total: 1
        }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({ availableFunds: { value: '0.00', currency: 'USD' } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const pullRes = await pullEbayOperations(env, USER_ID, {
      actor: 'system_job',
      sinceDays: 90,
      probePostOrder: false,
      maxTrackingFetches: 0
    });
    assert.equal(pullRes.pillar_status.finances_transactions.skipped_partial_window, 1);

    const reconAfter = db._raw.prepare('SELECT final_value_fee, promoted_listing_fee, shipping_label_cost, total_ebay_fees FROM ebay_fee_reconciliations WHERE sale_id = ?').get('sale-sosa-2');
    assert.equal(reconAfter.final_value_fee, 38.50);
    assert.equal(reconAfter.promoted_listing_fee, 11.31);
    assert.equal(reconAfter.shipping_label_cost, 14.50);
    assert.equal(reconAfter.total_ebay_fees, 64.31);

    // Ensure Attention d1_only does NOT open sale_fee_discrepancy
    await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', actor: 'muse_api' });
    const disc = db._raw.prepare("SELECT * FROM attention_items WHERE rule = ? AND status = 'open'").all(ATTENTION_RULES.SALE_FEE_DISCREPANCY);
    assert.equal(disc.length, 0);

    // Explicit historical from/to covering sale_date MUST still update ebay_fee_reconciliations
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({
          transactions: [
            {
              transactionId: 'txn-sale-full',
              transactionType: 'SALE',
              orderId: '18-15201-90007',
              totalFeeBasisAmount: { value: '305.00', currency: 'USD' },
              totalFeeAmount: { value: '39.00', currency: 'USD' },
              orderLineItems: [{ marketplaceFees: [{ feeType: 'FINAL_VALUE_FEE', amount: { value: '39.00', currency: 'USD' } }] }]
            },
            {
              transactionId: 'txn-ad-full',
              transactionType: 'NON_SALE_CHARGE',
              orderId: '18-15201-90007',
              feeType: 'AD_FEE',
              amount: { value: '11.31', currency: 'USD' },
              bookingEntry: 'DEBIT'
            }
          ],
          total: 2
        }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({ availableFunds: { value: '0.00', currency: 'USD' } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const histPull = await pullEbayOperations(env, USER_ID, {
      actor: 'muse_api',
      from: '2026-06-01',
      to: '2026-12-01',
      probePostOrder: false,
      maxTrackingFetches: 0
    });
    assert.equal(histPull.pillar_status.finances_transactions.staged_sales, 1);
    const reconHist = db._raw.prepare('SELECT final_value_fee FROM ebay_fee_reconciliations WHERE sale_id = ?').get('sale-sosa-2');
    assert.equal(reconHist.final_value_fee, 39.00);

    const syncRow = db._raw.prepare('SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(syncRow.last_ebay_sync_at, '2026-12-01 10:00:00');
  });

  it('rolling-window pullEbayOperations skips in-window partial promoted-only fee (fvf=0 vs recorded $13.21) and surfaces skipped_partial_window in Sync All', async () => {
    const recentBoundaryDate = new Date(Date.now() - 80 * 86400000).toISOString().slice(0, 10);
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status, listing_status, ebay_listing_id, ebay_inventory_sku,
        unit_price, true_total_cost, current_list_price, actual_sell_price, platform, quantity
      ) VALUES (
        'item-sosa-inwin', ?, 'inv-g1', 'Sammy Sosa In-Window', 'OP-SOSA-IW', 'Sold', 'Sold', '336900777888', 'OP-SOSA-IW',
        40, 40, 89.99, 79.99, 'eBay', 0
      )
    `).run(USER_ID);

    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee,
        net_proceeds, true_total_cost, net_profit, roi_pct, fee_reconciled_at
      ) VALUES (
        'sale-sosa-inwin', ?, 'item-sosa-inwin', ?, 'eBay', '18-15201-90007',
        79.99, 6.95, 8.62,
        13.21, 0.00, 11.31,
        53.80, 40.00, 13.80, 0.345, '2026-12-20 12:00:00'
      )
    `).run(USER_ID, recentBoundaryDate);

    db._raw.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee, total_ebay_fees,
        estimated_fees, fee_delta, reconciled_net_profit, finances_api_raw
      ) VALUES (
        'recon-sosa-inwin', 'sale-sosa-inwin', ?, '18-15201-90007',
        13.21, 11.31, 8.62, 0, 0, 33.14,
        13.21, 0, 13.80, ?
      )
    `).run(USER_ID, JSON.stringify({ version: '1.0', transaction_count: 3 }));

    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/sell/inventory/v1/inventory_item')) {
        return new Response(JSON.stringify({ inventoryItems: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({
          transactions: [{
            transactionId: 'txn-ad-only-inwin',
            transactionType: 'NON_SALE_CHARGE',
            transactionDate: new Date(Date.now() - 2 * 86400000).toISOString(),
            orderId: '18-15201-90007',
            feeType: 'AD_FEE',
            amount: { value: '11.31', currency: 'USD' },
            bookingEntry: 'DEBIT'
          }],
          total: 1
        }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [], total: 0 }), { status: 200 });
      }
      if (s.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({ availableFunds: { value: '0.00', currency: 'USD' } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const pullRes = await pullEbayOperations(env, USER_ID, {
      actor: 'system_job',
      sinceDays: 90,
      probePostOrder: false,
      maxTrackingFetches: 0
    });
    assert.equal(pullRes.pillar_status.finances_transactions.skipped_partial_window, 1);
    assert.equal(pullRes.pillar_status.finances_transactions.skipped_partial_window_orders.length, 1);
    assert.equal(pullRes.pillar_status.finances_transactions.skipped_partial_window_orders[0].ebay_order_id, '18-15201-90007');
    assert.equal(pullRes.pillar_status.finances_transactions.skipped_partial_window_orders[0].reason, 'zero_final_value_fee_partial_window');

    const reconAfter = db._raw.prepare('SELECT final_value_fee, promoted_listing_fee, shipping_label_cost, total_ebay_fees FROM ebay_fee_reconciliations WHERE sale_id = ?').get('sale-sosa-inwin');
    assert.equal(reconAfter.final_value_fee, 13.21);
    assert.equal(reconAfter.promoted_listing_fee, 11.31);
    assert.equal(reconAfter.shipping_label_cost, 8.62);
    assert.equal(reconAfter.total_ebay_fees, 33.14);

    // Confirm Sync All surfaces operations_pull.pillar_status and skipped_partial_window
    const syncAllRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sync/all', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({})
    }), env);
    assert.equal(syncAllRes.status, 200);
    const syncAllBody = await syncAllRes.json();
    assert.equal(syncAllBody.steps.operations_pull.skipped_partial_window, 1);
    assert.equal(syncAllBody.steps.operations_pull.skipped_partial_window_orders[0].ebay_order_id, '18-15201-90007');
    assert.equal(syncAllBody.steps.operations_pull.pillar_status.finances_transactions.skipped_partial_window, 1);

    // Ensure no sale_fee_discrepancy was triggered
    const disc = db._raw.prepare("SELECT * FROM attention_items WHERE rule = ? AND status = 'open'").all(ATTENTION_RULES.SALE_FEE_DISCREPANCY);
    assert.equal(disc.length, 0);
  });

  it('listing_specifics_incomplete ignores populated aspects without required schema and exposes exact missing fields/aspects in evidence', () => {
    const longDesc = '<p>' + 'Authentic collectible item with complete buyer-facing description text. '.repeat(5) + '</p>';
    const { findings } = evaluateAttentionRules({
      items: [
        {
          id: 'item-ok-no-req',
          sku: 'OP-OK-1',
          item_name: 'Populated Without Required Schema',
          status: 'Listed',
          item_condition: 'New',
          current_list_price: 99,
          floor_price: 50,
          attributes: JSON.stringify({
            ebay_title: 'Authentic Collectible Item With Full Listing Title Over Fifty Characters',
            ebay_description: longDesc,
            category_id: '25386',
            ebay_aspects: { Brand: ['Topps'], Sport: ['Baseball'] }
          })
        },
        {
          id: 'item-nocat-has-aspects',
          sku: 'OP-NOCAT-1',
          item_name: 'Has Aspects Missing Category',
          status: 'Listed',
          item_condition: 'New',
          current_list_price: 75,
          floor_price: 40,
          attributes: JSON.stringify({
            ebay_description: longDesc,
            ebay_aspects: { Brand: ['Topps'] }
          })
        },
        {
          id: 'item-missing-req',
          sku: 'OP-MISS-1',
          item_name: 'Missing Required Aspect And Descriptor',
          status: 'Listed',
          item_condition: 'Ungraded',
          current_list_price: 60,
          floor_price: 30,
          attributes: JSON.stringify({
            ebay_description: longDesc,
            category_id: '261328',
            ebay_aspects: { Team: ['Chicago Cubs'] },
            ebay_aspects_required: ['Player/Athlete', 'Team'],
            condition_descriptor_required_ids: ['40001'],
            condition_descriptors: {}
          })
        }
      ],
      mode: 'd1_only'
    });

    const spec = findings.find(f => f.rule === ATTENTION_RULES.LISTING_SPECIFICS_INCOMPLETE);
    assert.ok(spec);
    assert.equal(spec.evidence.items.find(r => r.item_id === 'item-ok-no-req'), undefined);

    const noCatRow = spec.evidence.items.find(r => r.item_id === 'item-nocat-has-aspects');
    assert.ok(noCatRow);
    assert.deepEqual(noCatRow.missing_codes, ['missing_category_id']);
    assert.deepEqual(noCatRow.missing_fields, ['category_id']);

    const missReqRow = spec.evidence.items.find(r => r.item_id === 'item-missing-req');
    assert.ok(missReqRow);
    assert.equal(missReqRow.required_aspects_known, true);
    assert.deepEqual(missReqRow.missing_required_aspects, ['Player/Athlete']);
    assert.deepEqual(missReqRow.missing_condition_descriptors, ['40001']);
    assert.ok(missReqRow.missing_fields.includes('required_aspect:Player/Athlete'));
    assert.ok(missReqRow.missing_fields.includes('condition_descriptor:40001'));
    assert.ok(missReqRow.missing_details.some(m => m.includes('Player/Athlete')));
    assert.ok(missReqRow.missing_details.some(m => m.includes('40001')));
  });

  it('contains zero em dashes across modified files', () => {
    const files = [
      path.join(__dirname, '../functions/api/items/[id].js'),
      path.join(__dirname, '../functions/api/items/index.js'),
      path.join(__dirname, '../functions/api/sync/all.js'),
      path.join(__dirname, '../functions/utils/attentionEngine.js'),
      path.join(__dirname, '../functions/utils/listingCompleteness.js'),
      path.join(__dirname, '../functions/utils/ebayOperations.js'),
      path.join(__dirname, './metadata-attention-and-fee-preview-guards.test.js')
    ];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      assert.equal(text.includes('\u2014'), false, `Found em dash in ${f}`);
    }
  });
});
