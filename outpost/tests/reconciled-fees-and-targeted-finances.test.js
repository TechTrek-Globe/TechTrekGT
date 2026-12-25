import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import {
  pullEbayOperations,
  previewFeeReconciliation,
  applyFeeReconciliation
} from '../functions/utils/ebayOperations.js';
import { normalizeSaleInput } from '../functions/utils/sales.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-fin-fix-1';
const SECRET = 'test-fin-fix-secret-32-bytes-min!';
const MUSE_KEY = 'muse-fin-fix-test-key';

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

describe('Reconciled Fee Preservation & Targeted/Historical eBay Finances Reconciliation', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version)
      VALUES (?, 'fin@techtrekgt.com', 'hash', 'Fin Owner', 'Active', 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
      VALUES ('inv-1', ?, 'INV-001', 100, '2026-06-01')
    `).run(USER_ID);
    const encAccess = await encryptToken('mock-fin-access-token', SECRET);
    const encRefresh = await encryptToken('mock-fin-refresh-token', SECRET);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-fin-1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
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

  it('normalizeSaleInput derives net_proceeds from explicit platform_fees_amt when net_proceeds is omitted', () => {
    const rec = normalizeSaleInput({
      item_id: 'it-1',
      sale_date: '2026-08-01',
      platform: 'eBay',
      gross_sale_price: 55.00,
      buyer_shipping_paid: 6.95,
      actual_shipping_cost: 5.50,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      platform_fees_amt: 9.12,
      promoted_listing_fee: 1.50,
      payment_processing_amt: 0,
      true_total_cost: 10.00
    }, { id: 'it-1', true_total_cost: 10.00 });

    assert.equal(rec.platform_fees_amt, 9.12);
    // 55.00 + 6.95 - 5.50 - 9.12 - 1.50 = 45.83
    assert.equal(rec.net_proceeds, 45.83);
    assert.equal(rec.net_profit, 35.83);
    assert.ok(Math.abs(rec.roi_pct - 3.583) < 1e-9);
  });

  it('PUT /api/v1/sales/:id preserves reconciled fees and fee_reconciled_at when only gross_sale_price changes, and honors explicit overrides', async () => {
    const reconciledTs = '2026-10-15 14:22:10';
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, unit_price, true_total_cost)
      VALUES ('it-rec-1', ?, 'inv-1', 'La Aurora Ashtray', 'OP-260701-LA01', 'Sold', 10, 10)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, gross_sale_price,
        buyer_shipping_paid, actual_shipping_cost, platform_fee_pct, platform_flat_fee,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee,
        net_proceeds, true_total_cost, net_profit, roi_pct,
        ebay_order_id, fee_reconciled_at
      ) VALUES (
        'sale-rec11111', ?, 'it-rec-1', '2026-07-18', 'eBay', 50.00,
        6.95, 5.50, 0.136, 0.40,
        9.12, 0.00, 1.50,
        40.83, 10.00, 30.83, 3.083,
        '24-14900-11111', ?
      )
    `).run(USER_ID, reconciledTs);

    // 1. Update only gross_sale_price: reconciled actuals & timestamp must remain intact
    const putRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales/sale-rec11111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': MUSE_KEY },
      body: JSON.stringify({ gross_sale_price: 55.00 })
    }), env);
    assert.equal(putRes.status, 200);
    const body = await putRes.json();
    assert.equal(body.sale.gross_sale_price, 55.00);
    assert.equal(body.sale.platform_fees_amt, 9.12, 'reconciled platform_fees_amt must be preserved');
    assert.equal(body.sale.promoted_listing_fee, 1.50, 'reconciled promoted_listing_fee must be preserved');
    assert.equal(body.sale.actual_shipping_cost, 5.50, 'reconciled actual_shipping_cost must be preserved');
    assert.equal(body.sale.fee_reconciled_at, reconciledTs, 'fee_reconciled_at must remain unchanged');
    // 55.00 + 6.95 - 5.50 - 9.12 - 1.50 = 45.83
    assert.equal(body.sale.net_proceeds, 45.83);
    assert.equal(body.sale.net_profit, 35.83);

    // 2. Explicit platform_fees_amt override must be honored
    const overrideRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales/sale-rec11111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': MUSE_KEY },
      body: JSON.stringify({ platform_fees_amt: 8.00 })
    }), env);
    assert.equal(overrideRes.status, 200);
    const overrideBody = await overrideRes.json();
    assert.equal(overrideBody.sale.platform_fees_amt, 8.00);
    // 55.00 + 6.95 - 5.50 - 8.00 - 1.50 = 46.95
    assert.equal(overrideBody.sale.net_proceeds, 46.95);

    // 3. Explicit fee_reconciled_at: null clears reconciliation and recomputes via formula
    const clearRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales/sale-rec11111', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': MUSE_KEY },
      body: JSON.stringify({ fee_reconciled_at: null })
    }), env);
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.sale.fee_reconciled_at, null);
    // formula: 55.00 * 0.136 + 0.40 = 7.88
    assert.equal(clearBody.sale.platform_fees_amt, 7.88);
  });

  it('targeted sale_ids reconciliation fetches Finances by orderId for >90d sale, stages & applies actuals, and leaves last_ebay_sync_at untouched', async () => {
    const oldOrderId = '24-14938-62726';
    db._raw.prepare(`
      INSERT INTO auction_items (id, user_id, invoice_id, item_name, sku, status, unit_price, true_total_cost)
      VALUES ('it-topps-1', ?, 'inv-1', 'Topps Super Box', 'OP-260726-TP01', 'Sold', 30, 30)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, gross_sale_price,
        buyer_shipping_paid, actual_shipping_cost, platform_fee_pct, platform_flat_fee,
        platform_fees_amt, payment_processing_amt, promoted_listing_fee,
        net_proceeds, true_total_cost, net_profit, roi_pct,
        ebay_order_id, fee_reconciled_at
      ) VALUES (
        'sale-topps111', ?, 'it-topps-1', '2026-07-26', 'eBay', 61.99,
        6.95, 0.00, 0.136, 0.40,
        8.83, 0.00, 0.00,
        60.11, 30.00, 30.11, 1.0037,
        ?, NULL
      )
    `).run(USER_ID, oldOrderId);

    const calledUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes('/sell/finances/v1/transaction') && decodeURIComponent(u).includes(`orderId:{${oldOrderId}}`)) {
        return new Response(JSON.stringify({
          transactions: [
            {
              transactionId: 'txn-sale-1',
              transactionType: 'SALE',
              transactionDate: '2026-07-26T18:00:00.000Z',
              orderId: oldOrderId,
              totalFeeBasisAmount: { value: '68.94', currency: 'USD' },
              orderLineItems: [{
                promotedListingRate: '3.0',
                marketplaceFees: [
                  { feeType: 'FINAL_VALUE_FEE', amount: { value: '9.41', currency: 'USD' } },
                  { feeType: 'REGULATORY_OPERATING_FEE', amount: { value: '0.25', currency: 'USD' } }
                ]
              }]
            },
            {
              transactionId: 'txn-ad-1',
              transactionType: 'NON_SALE_CHARGE',
              transactionDate: '2026-07-26T18:05:00.000Z',
              orderId: oldOrderId,
              feeType: 'AD_FEE',
              amount: { value: '2.07', currency: 'USD' }
            },
            {
              transactionId: 'txn-ship-1',
              transactionType: 'SHIPPING_LABEL',
              transactionDate: '2026-07-27T11:00:00.000Z',
              orderId: oldOrderId,
              amount: { value: '7.18', currency: 'USD' }
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    // 1. Targeted pull via API route
    const pullRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Muse-Api-Key': MUSE_KEY },
      body: JSON.stringify({ sale_ids: ['sale-topps111'] })
    }), env);
    assert.equal(pullRes.status, 200);
    const pullBody = await pullRes.json();
    assert.equal(pullBody.mode, 'targeted_finances');
    assert.equal(pullBody.staged_sales, 1);
    assert.equal(pullBody.status, 'success');
    assert.equal(calledUrls.length, 1);
    assert.ok(decodeURIComponent(calledUrls[0]).includes(`orderId:{${oldOrderId}}`));

    // Staged in ebay_fee_reconciliations; auction_sales not mutated yet
    const recon = db._raw.prepare('SELECT * FROM ebay_fee_reconciliations WHERE sale_id = ?').get('sale-topps111');
    assert.ok(recon);
    assert.equal(recon.final_value_fee, 9.41);
    assert.equal(recon.regulatory_fee, 0.25);
    assert.equal(recon.promoted_listing_fee, 2.07);
    assert.equal(recon.shipping_label_cost, 7.18);

    // 2. Preview & apply exact actuals via HMAC preview_token
    const preview = await previewFeeReconciliation(env, USER_ID, 'muse_api', { sale_ids: ['sale-topps111'] });
    assert.equal(preview.count, 1);
    assert.equal(preview.candidates[0].after.platform_fees_amt, 9.66); // 9.41 + 0.25
    assert.equal(preview.candidates[0].after.promoted_listing_fee, 2.07);
    assert.equal(preview.candidates[0].after.actual_shipping_cost, 7.18);
    // 61.99 + 6.95 - (9.66 + 2.07 + 7.18) = 50.03
    assert.equal(preview.candidates[0].after.net_proceeds, 50.03);

    const applied = await applyFeeReconciliation(env, USER_ID, 'muse_api', {
      preview_token: preview.preview_token,
      selected_sale_ids: ['sale-topps111']
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.body.applied_count, 1);

    const saleAfter = db._raw.prepare('SELECT * FROM auction_sales WHERE id = ?').get('sale-topps111');
    assert.equal(saleAfter.platform_fees_amt, 9.66);
    assert.equal(saleAfter.promoted_listing_fee, 2.07);
    assert.equal(saleAfter.actual_shipping_cost, 7.18);
    assert.equal(saleAfter.net_proceeds, 50.03);
    assert.ok(saleAfter.fee_reconciled_at, 'fee_reconciled_at must be stamped after apply');

    // sync_audit recorded
    const audit = db._raw.prepare("SELECT * FROM sync_audit WHERE user_id = ? AND operation = 'pull_ebay_fees'").all(USER_ID);
    assert.equal(audit.length, 1);

    // last_ebay_sync_at untouched
    const settings = db._raw.prepare('SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(settings.last_ebay_sync_at, '2026-12-01 10:00:00');
  });

  it('historical from/to pull passes explicit transactionDate range to Finances API without touching last_ebay_sync_at', async () => {
    const seenUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      seenUrls.push(decodeURIComponent(u));
      if (u.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({ transactions: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({ availableFunds: { value: '0', currency: 'USD' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const res = await pullEbayOperations(env, USER_ID, {
      from: '2026-07-01',
      to: '2026-12-25',
      probePostOrder: false,
      skipAttentionRefresh: true
    });
    assert.equal(res.success, true);
    const finUrl = seenUrls.find(u => u.includes('/sell/finances/v1/transaction'));
    assert.ok(finUrl, 'Finances transaction URL must be called');
    assert.ok(finUrl.includes('transactionDate:[2026-07-01T00:00:00.000Z..2026-12-25T23:59:59.999Z]'), `Unexpected filter URL: ${finUrl}`);

    const settings = db._raw.prepare('SELECT last_ebay_sync_at FROM outpost_sync_settings WHERE user_id = ?').get(USER_ID);
    assert.equal(settings.last_ebay_sync_at, '2026-12-01 10:00:00');
  });

  it('contains zero em dashes across all modified and new files', () => {
    const files = [
      'functions/utils/sales.js',
      'functions/api/sales/[id].js',
      'functions/utils/ebayOperations.js',
      'functions/api/ebay/operations.js',
      'tests/reconciled-fees-and-targeted-finances.test.js'
    ];
    for (const f of files) {
      const content = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.equal(content.includes('\u2014'), false, `${f} must not contain em dashes`);
    }
  });
});
