import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import { hashSecret } from '../functions/utils/apiIntegrations.js';
import {
  isVineItem,
  resolveVineLandingCost
} from '../functions/utils/auction.js';
import {
  summarizeOrderFinancesTransactions,
  fetchEbayOrderFinances,
  reconcileAndSaveEbaySale,
  extractFeeLinesFromTransactions,
  buildFinancesSummary
} from '../functions/api/ebay/tokenHelper.js';
import { getItemFloorMetrics } from '../src/utils/pricingMetrics.js';
import { computeItemSummaryMetrics } from '../src/utils/itemSummaryMetrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-vine-fees-1';
const SECRET = 'test-vine-fees-secret-32-bytes-ok!';
const MUSE_KEY = 'muse-vine-fees-test-key';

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

function buildReproFinancesTransactions() {
  return [
    {
      transactionId: 'txn-sale-1',
      transactionType: 'SALE',
      bookingEntry: 'CREDIT',
      transactionDate: '2026-09-10T12:00:00.000Z',
      amount: { value: '33.82', currency: 'USD' },
      totalFeeBasisAmount: { value: '42.39', currency: 'USD' },
      totalFeeAmount: { value: '6.17', currency: 'USD' },
      orderLineItems: [
        {
          feeBasisAmount: { value: '42.39', currency: 'USD' },
          marketplaceFees: [
            { feeType: 'FINAL_VALUE_FEE', amount: { value: '6.17', currency: 'USD' } }
          ]
        }
      ]
    },
    {
      transactionId: 'txn-lbl-1',
      transactionType: 'SHIPPING_LABEL',
      bookingEntry: 'DEBIT',
      transactionDate: '2026-09-10T14:00:00.000Z',
      amount: { value: '7.57', currency: 'USD' },
      references: [{ referenceId: '1ZAC9818YW32788944', referenceType: 'TRACKING_NUMBER' }]
    },
    {
      transactionId: 'txn-lbl-2',
      transactionType: 'SHIPPING_LABEL',
      bookingEntry: 'DEBIT',
      transactionDate: '2026-09-11T10:00:00.000Z',
      amount: { value: '7.57', currency: 'USD' },
      references: [{ referenceId: '1ZAC9818YW23175524', referenceType: 'TRACKING_NUMBER' }]
    },
    {
      transactionId: 'txn-lbl-3-void',
      transactionType: 'SHIPPING_LABEL',
      bookingEntry: 'CREDIT',
      transactionDate: '2026-09-12T08:00:00.000Z',
      amount: { value: '7.57', currency: 'USD' },
      transactionMemo: 'Voided shipping label refund',
      references: [{ referenceId: '1ZAC9818YW32788944', referenceType: 'TRACKING_NUMBER' }]
    }
  ];
}

describe('Vine Landing Cost & eBay Sold Order Fee/Label Netting', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version, is_admin)
      VALUES (?, 'owner@techtrekgt.com', 'hash', 'Owner', 'Active', 1, 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_platforms (id, user_id, name, fee_pct, flat_fee, is_default)
      VALUES ('plat-ebay', ?, 'eBay', 0.136, 0.40, 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, discount, shipping, tax, date_acquired)
      VALUES ('inv-vine-1', ?, 'AMAZON-B0UNFX0001-111-1234567-1234567', 0, 0, 0, 0, '2026-09-02')
    `).run(USER_ID);
    const encAccess = await encryptToken('mock-ebay-access', SECRET);
    const encRefresh = await encryptToken('mock-ebay-refresh', SECRET);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
    `).run(USER_ID, encAccess, encRefresh, 'https://api.ebay.com/oauth/api_scope/sell.finances');
    const integrationToken = 'op_sec_test_vine_fees_token_123456';
    const hashedIntegrationToken = await hashSecret(integrationToken);
    db._raw.prepare(`
      INSERT INTO api_integrations (id, user_id, label, secret_hash)
      VALUES ('int-1', ?, 'VineScout Test', ?)
    `).run(USER_ID, hashedIntegrationToken);
    env = {
      DB: db,
      JWT_SECRET: SECRET,
      TOKEN_ENCRYPTION_KEY: SECRET,
      MUSE_API_KEY: MUSE_KEY,
      MUSE_OWNER_USER_ID: USER_ID,
      _testIntegrationToken: integrationToken
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  const museHeaders = (extra = {}) => ({
    'X-Muse-Api-Key': MUSE_KEY,
    'Content-Type': 'application/json',
    ...extra
  });

  it('Case 1: Repro OP-260902-UNFX / order 09-15449-38224 nets voided label, excludes sales tax, and uses Vine Tax Cost', async () => {
    const txns = buildReproFinancesTransactions();
    const summary = summarizeOrderFinancesTransactions('09-15449-38224', txns);

    assert.equal(summary.seller_gross_amount, 39.99);
    assert.equal(summary.gross_sale_amount, 39.99);
    assert.equal(summary.ebay_collected_tax, 2.40);
    assert.equal(summary.final_value_fee, 6.17);
    assert.equal(summary.shipping_label_debits, 15.14);
    assert.equal(summary.shipping_label_credits, 7.57);
    assert.equal(summary.shipping_label_cost, 7.57);
    assert.equal(summary.has_shipping_label_txns, true);

    // buildFinancesSummary retains bookingEntry and references
    const storedSummary = JSON.parse(buildFinancesSummary(txns));
    const voided = storedSummary.transactions.find(t => t.transactionId === 'txn-lbl-3-void');
    assert.equal(voided.bookingEntry, 'CREDIT');
    assert.equal(voided.references[0].referenceId, '1ZAC9818YW32788944');

    // extractFeeLinesFromTransactions preserves negative sign on credit
    const feeLines = extractFeeLinesFromTransactions(txns, {
      reconciliationId: 'recon-repro',
      saleId: 'sale-repro',
      userId: USER_ID,
      ebayOrderId: '09-15449-38224'
    });
    const creditLine = feeLines.find(l => l.transaction_type === 'SHIPPING_LABEL' && l.amount < 0);
    assert.ok(creditLine);
    assert.equal(creditLine.amount, -7.57);

    // fetchEbayOrderFinances delegates to summarizeOrderFinancesTransactions
    globalThis.fetch = async () => new Response(JSON.stringify({ transactions: txns }), { status: 200 });
    const fetched = await fetchEbayOrderFinances(env, 'tok', '09-15449-38224');
    assert.equal(fetched.seller_gross_amount, 39.99);
    assert.equal(fetched.ebay_collected_tax, 2.40);
    assert.equal(fetched.shipping_label_cost, 7.57);

    // Insert Vine item OP-260902-UNFX with stale true_total_cost = 0, tax_cost = 18.49
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status,
        unit_price, true_total_cost, prorated_tax, is_vinescout, etv, tax_cost,
        platform, platform_fee_pct, platform_flat_fee, est_shipping_cost,
        date_acquired, date_listed, attributes
      ) VALUES (
        'item-unfx-1', ?, 'inv-vine-1', 'Vine Repro Item', 'OP-260902-UNFX', 'Listed',
        0, 0, 0, 1, 79.99, 18.49,
        'eBay', 0.136, 0.40, 7.57,
        '2026-09-02', '2026-09-05', ?
      )
    `).run(USER_ID, JSON.stringify({ is_vinescout: true, source: 'amazon_vinescout', etv: 79.99, tax_cost: 18.49 }));

    const itemRow = db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-unfx-1');
    const saved = await reconcileAndSaveEbaySale(
      env,
      USER_ID,
      itemRow,
      { orderId: '09-15449-38224', lineItemCost: 39.99, deliveryCost: 0, saleDate: '2026-09-10' },
      fetched
    );

    assert.equal(saved.sale.gross_sale_price, 39.99);
    assert.equal(saved.sale.buyer_shipping_paid, 0);
    assert.equal(saved.sale.platform_fees_amt, 6.17);
    assert.equal(saved.sale.actual_shipping_cost, 7.57);
    assert.equal(saved.sale.net_proceeds, 26.25);
    assert.equal(saved.sale.true_total_cost, 18.49);
    assert.equal(saved.sale.net_profit, 7.76);
    assert.ok(Math.abs(saved.sale.roi_pct - (7.76 / 18.49)) < 0.0001);
  });

  it('Case 2: All shipping labels voided ($0.00) overwrites stale label cost via reconcileAndSaveEbaySale and POST /api/ebay/reconcile', async () => {
    const allVoidedTxns = [
      {
        transactionId: 'txn-sale-v',
        transactionType: 'SALE',
        bookingEntry: 'CREDIT',
        amount: { value: '33.82' },
        totalFeeBasisAmount: { value: '42.39' },
        totalFeeAmount: { value: '6.17' }
      },
      {
        transactionId: 'txn-lbl-d',
        transactionType: 'SHIPPING_LABEL',
        bookingEntry: 'DEBIT',
        amount: { value: '7.57' }
      },
      {
        transactionId: 'txn-lbl-c',
        transactionType: 'SHIPPING_LABEL',
        bookingEntry: 'CREDIT',
        amount: { value: '7.57' }
      }
    ];
    const fin = summarizeOrderFinancesTransactions('09-11111-22222', allVoidedTxns);
    assert.equal(fin.shipping_label_cost, 0);
    assert.equal(fin.has_shipping_label_txns, true);

    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status,
        unit_price, true_total_cost, platform, platform_fee_pct, platform_flat_fee, est_shipping_cost
      ) VALUES (
        'item-void-1', ?, 'inv-vine-1', 'Voided Label Item', 'OP-260902-VOID', 'Sold',
        10, 10, 'eBay', 0.136, 0.40, 7.57
      )
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fee_pct, platform_flat_fee, platform_fees_amt,
        payment_processing_amt, promoted_listing_fee, net_proceeds,
        true_total_cost, net_profit, roi_pct
      ) VALUES (
        'sale-void-1', ?, 'item-void-1', '2026-09-10', 'eBay', '09-11111-22222',
        39.99, 0, 7.57, 0.136, 0.40, 6.17, 0, 0, 26.25, 10, 16.25, 1.625
      )
    `).run(USER_ID);

    globalThis.fetch = async () => new Response(JSON.stringify({ transactions: allVoidedTxns }), { status: 200 });
    const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/reconcile', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({ sale_id: 'sale-void-1', ebay_order_id: '09-11111-22222' })
    }), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.fee_breakdown.shipping_label_cost, 0);
    assert.equal(body.fee_breakdown.has_shipping_label_txns, true);

    const updatedSale = db._raw.prepare('SELECT actual_shipping_cost, net_proceeds, net_profit FROM auction_sales WHERE id = ?').get('sale-void-1');
    assert.equal(updatedSale.actual_shipping_cost, 0);
    assert.equal(updatedSale.net_proceeds, 33.82);
    assert.equal(updatedSale.net_profit, 23.82);
  });

  it('Case 3: Shipping label not yet posted preserves existing actual_shipping_cost and subtracts it from net_proceeds', async () => {
    const noLabelTxns = [
      {
        transactionId: 'txn-sale-nl',
        transactionType: 'SALE',
        bookingEntry: 'CREDIT',
        amount: { value: '33.82' },
        totalFeeBasisAmount: { value: '42.39' },
        totalFeeAmount: { value: '6.17' }
      }
    ];
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status,
        unit_price, true_total_cost, platform, est_shipping_cost
      ) VALUES (
        'item-nl-1', ?, 'inv-vine-1', 'No Label Yet Item', 'OP-260902-NOLB', 'Sold',
        10, 10, 'eBay', 6.50
      )
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fee_pct, platform_flat_fee, platform_fees_amt,
        payment_processing_amt, promoted_listing_fee, net_proceeds,
        true_total_cost, net_profit, roi_pct
      ) VALUES (
        'sale-nl-1', ?, 'item-nl-1', '2026-09-10', 'eBay', '09-33333-44444',
        39.99, 0, 6.50, 0.136, 0.40, 6.17, 0, 0, 27.32, 10, 17.32, 1.732
      )
    `).run(USER_ID);

    globalThis.fetch = async () => new Response(JSON.stringify({ transactions: noLabelTxns }), { status: 200 });
    const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/reconcile', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({ sale_id: 'sale-nl-1', ebay_order_id: '09-33333-44444' })
    }), env);
    assert.equal(res.status, 200);

    const updatedSale = db._raw.prepare('SELECT actual_shipping_cost, net_proceeds, net_profit FROM auction_sales WHERE id = ?').get('sale-nl-1');
    assert.equal(updatedSale.actual_shipping_cost, 6.50);
    assert.equal(updatedSale.net_proceeds, 27.32);
    assert.equal(updatedSale.net_profit, 17.32);
  });

  it('Case 4: Promoted listing ad fee + FVF are never double-counted in platform_fees_amt or PUT /api/sales/:id', async () => {
    const adTxns = [
      {
        transactionId: 'txn-sale-ad',
        transactionType: 'SALE',
        bookingEntry: 'CREDIT',
        amount: { value: '42.00' },
        totalFeeBasisAmount: { value: '50.00' },
        totalFeeAmount: { value: '8.00' },
        orderLineItems: [{
          marketplaceFees: [
            { feeType: 'FINAL_VALUE_FEE', amount: { value: '6.50' } },
            { feeType: 'AD_FEE', amount: { value: '1.50' } }
          ]
        }]
      },
      {
        transactionId: 'txn-lbl-ad',
        transactionType: 'SHIPPING_LABEL',
        bookingEntry: 'DEBIT',
        amount: { value: '5.00' }
      }
    ];
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status,
        unit_price, true_total_cost, platform, est_shipping_cost
      ) VALUES (
        'item-ad-1', ?, 'inv-vine-1', 'Promoted Item', 'OP-260902-AD01', 'Listed',
        10, 10, 'eBay', 5.00
      )
    `).run(USER_ID);
    const itemRow = db._raw.prepare('SELECT * FROM auction_items WHERE id = ?').get('item-ad-1');
    const fin = summarizeOrderFinancesTransactions('09-55555-66666', adTxns);
    const saved = await reconcileAndSaveEbaySale(
      env,
      USER_ID,
      itemRow,
      { orderId: '09-55555-66666', lineItemCost: 50.00, deliveryCost: 0, saleDate: '2026-09-10' },
      fin
    );

    assert.equal(saved.sale.platform_fees_amt, 6.50);
    assert.equal(saved.sale.promoted_listing_fee, 1.50);
    assert.equal(saved.sale.actual_shipping_cost, 5.00);
    assert.equal(saved.sale.net_proceeds, 37.00);
    assert.equal(saved.sale.net_profit, 27.00);

    // Updating unrelated field preserves reconciled split without double-deduction
    const putRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/sales/${saved.sale.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({ buyer_handle: 'buyer123' })
    }), env);
    assert.equal(putRes.status, 200);
    const afterPut = db._raw.prepare('SELECT platform_fees_amt, promoted_listing_fee, net_proceeds, net_profit FROM auction_sales WHERE id = ?').get(saved.sale.id);
    assert.equal(afterPut.platform_fees_amt, 6.50);
    assert.equal(afterPut.promoted_listing_fee, 1.50);
    assert.equal(afterPut.net_proceeds, 37.00);
    assert.equal(afterPut.net_profit, 27.00);
  });

  it('Case 5: POST /api/import/amazon does not double-count Vine tax_cost into true_total_cost', async () => {
    const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/import/amazon', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env._testIntegrationToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        asin: 'B0UNFX9999',
        title: 'Vine Test Gadget',
        etv: 79.99,
        tax_cost: 18.49,
        order_id: '111-9999999-8888888'
      })
    }), env);
    assert.equal(res.status, 201);
    const { item_id } = await res.json();
    const row = db._raw.prepare('SELECT unit_price, prorated_tax, true_total_cost, tax_cost, etv FROM auction_items WHERE id = ?').get(item_id);
    assert.equal(row.unit_price, 18.49);
    assert.equal(row.prorated_tax, 0);
    assert.equal(row.true_total_cost, 18.49);
    assert.equal(row.tax_cost, 18.49);
    assert.equal(row.etv, 79.99);
  });

  it('Case 6: POST /api/invoices, POST /api/items, and PUT /api/items/:id enforce Vine Tax Cost and sync Sold sale', async () => {
    // POST /api/invoices
    const invRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/invoices', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        invoice_ref: 'AMAZON-ORDER-TEST-1',
        tax: 10.00,
        items: [{
          item_name: 'Vine Invoice Item',
          unit_price: 0,
          is_vinescout: true,
          etv: 50.00,
          tax_cost: 12.50,
          addon_auth_cost: 2.50,
          platform: 'eBay'
        }]
      })
    }), env);
    assert.equal(invRes.status, 201);
    const invBody = await invRes.json();
    const invItem = db._raw.prepare('SELECT unit_price, prorated_tax, true_total_cost FROM auction_items WHERE id = ?').get(invBody.items[0].id);
    assert.equal(invItem.unit_price, 12.50);
    assert.equal(invItem.prorated_tax, 0);
    assert.equal(invItem.true_total_cost, 15.00);

    // POST /api/items
    const createRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/items', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_name: 'Vine Direct Create Item',
        is_vinescout: true,
        etv: 79.99,
        tax_cost: 18.49,
        unit_price: 0
      })
    }), env);
    assert.equal(createRes.status, 201);
    const { item: created } = await createRes.json();
    assert.equal(created.unit_price, 18.49);
    assert.equal(created.true_total_cost, 18.49);

    // Record a sale, then update tax_cost via PUT /api/items/:id
    const saleRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_id: created.id,
        sale_date: '2026-09-10',
        platform: 'eBay',
        gross_sale_price: 39.99,
        buyer_shipping_paid: 0,
        actual_shipping_cost: 7.57,
        platform_fees_amt: 6.17,
        net_proceeds: 26.25
      })
    }), env);
    assert.equal(saleRes.status, 201);

    const putRes = await worker.fetch(new Request(`https://techtrekgt.com/outpost/api/v1/items/${created.id}`, {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({ tax_cost: 20.00 })
    }), env);
    assert.equal(putRes.status, 200);

    const updatedItem = db._raw.prepare('SELECT unit_price, prorated_tax, true_total_cost FROM auction_items WHERE id = ?').get(created.id);
    const updatedSale = db._raw.prepare('SELECT true_total_cost, net_proceeds, net_profit, roi_pct FROM auction_sales WHERE item_id = ?').get(created.id);
    assert.equal(updatedItem.unit_price, 20.00);
    assert.equal(updatedItem.prorated_tax, 0);
    assert.equal(updatedItem.true_total_cost, 20.00);
    assert.equal(updatedSale.true_total_cost, 20.00);
    assert.equal(updatedSale.net_proceeds, 26.25);
    assert.equal(updatedSale.net_profit, 6.25);
    assert.ok(Math.abs(updatedSale.roi_pct - 0.3125) < 0.0001);
  });

  it('Case 7: Zero-cost Vine item ($0 ETV, $0 tax_cost) produces true_total_cost 0 and roi_pct 0 without NaN', async () => {
    const vc = resolveVineLandingCost({ is_vinescout: 1, etv: 0, tax_cost: 0, addon_cost: 0 });
    assert.equal(vc.trueTotalCost, 0);
    assert.equal(vc.unitPrice, 0);
    assert.equal(vc.proratedTax, 0);
    assert.equal(isVineItem({ is_vinescout: 1 }), true);

    const res = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/import/amazon', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env._testIntegrationToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ asin: 'B0ZERO0001', title: 'Free Vine Beauty', etv: 0, tax_cost: 0, order_id: '111-0000000-0000001' })
    }), env);
    assert.equal(res.status, 201);
    const { item_id } = await res.json();
    const saleRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/sales', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        item_id,
        sale_date: '2026-09-10',
        platform: 'eBay',
        gross_sale_price: 20.00,
        net_proceeds: 12.00
      })
    }), env);
    assert.equal(saleRes.status, 201);
    const { sale } = await saleRes.json();
    const saleRow = db._raw.prepare('SELECT true_total_cost, roi_pct FROM auction_sales WHERE id = ?').get(sale.id);
    assert.equal(saleRow.true_total_cost, 0);
    assert.equal(saleRow.roi_pct, 0);
    assert.equal(Number.isNaN(saleRow.roi_pct), false);
  });

  it('Case 8: Frontend pricingMetrics and itemSummaryMetrics honor Vine Tax Cost and $0.00 realized fields', () => {
    const item = {
      is_vinescout: 1,
      tax_cost: 18.49,
      unit_price: 0,
      prorated_tax: 18.49,
      true_total_cost: 36.98,
      current_list_price: 39.99,
      status: 'Sold'
    };
    const floorMetrics = getItemFloorMetrics(item);
    assert.equal(floorMetrics.landedCost, 18.49);
    assert.equal(floorMetrics.acquisition, 18.49);
    assert.equal(floorMetrics.proratedTax, 0);

    const summary = computeItemSummaryMetrics({
      item,
      form: { status: 'Sold', current_list_price: '39.99', true_total_cost: '18.49' },
      sale: {
        gross_sale_price: 39.99,
        buyer_shipping_paid: 0,
        actual_shipping_cost: 0,
        platform_fees_amt: 6.17,
        promoted_listing_fee: 0,
        payment_processing_amt: 0.30,
        net_proceeds: 0,
        net_profit: -18.49
      }
    });
    assert.equal(summary.actualShippingLabel, 0);
    assert.equal(summary.actualNetProceeds, 0);
    assert.equal(summary.actualNetProfit, -18.49);
    assert.equal(summary.actualPaymentProcessingFee, 0.30);
  });

  it('Case 9: vine-cost-reconcile-preview is read-only, stale token returns 409, apply updates atomically, and idempotency_key replays', async () => {
    db._raw.prepare(`
      INSERT INTO auction_items (
        id, user_id, invoice_id, item_name, sku, status,
        unit_price, prorated_tax, true_total_cost, is_vinescout, etv, tax_cost,
        platform, platform_fee_pct, platform_flat_fee, est_shipping_cost, attributes
      ) VALUES (
        'item-vrec-1', ?, 'inv-vine-1', 'Backfill Vine Item', 'OP-260902-UNFX', 'Sold',
        0, 0, 0, 1, 79.99, 18.49,
        'eBay', 0.136, 0.40, 7.57, ?
      )
    `).run(USER_ID, JSON.stringify({ is_vinescout: true, tax_cost: 18.49, etv: 79.99 }));
    db._raw.prepare(`
      INSERT INTO auction_sales (
        id, user_id, item_id, sale_date, platform, ebay_order_id,
        gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
        platform_fee_pct, platform_flat_fee, platform_fees_amt,
        payment_processing_amt, promoted_listing_fee, net_proceeds,
        true_total_cost, net_profit, roi_pct
      ) VALUES (
        'sale-vrec-1', ?, 'item-vrec-1', '2026-09-10', 'eBay', '09-15449-38224',
        39.99, 0, 7.57, 0.136, 0.40, 6.17, 0, 0, 26.25, 0, 26.25, 0
      )
    `).run(USER_ID);

    // Preview is strictly read-only
    const prevRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/vine-cost-reconcile-preview', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({})
    }), env);
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();
    assert.equal(prev.count, 1);
    assert.equal(prev.sale_count, 1);
    assert.equal(prev.candidates[0].before.true_total_cost, 0);
    assert.equal(prev.candidates[0].after.true_total_cost, 18.49);
    assert.equal(prev.candidates[0].sale.after.net_profit, 7.76);
    assert.ok(prev.preview_token);

    // Verify 0 DB writes from preview
    assert.equal(db._raw.prepare('SELECT true_total_cost FROM auction_items WHERE id = ?').get('item-vrec-1').true_total_cost, 0);
    assert.equal(db._raw.prepare('SELECT net_profit FROM auction_sales WHERE id = ?').get('sale-vrec-1').net_profit, 26.25);

    // Apply with valid token + idempotency key
    const applyRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/vine-cost-reconcile-apply', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        preview_token: prev.preview_token,
        idempotency_key: 'idem-vine-rec-1'
      })
    }), env);
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.applied_count, 1);
    assert.equal(applyBody.sale_updated_count, 1);

    const itemAfter = db._raw.prepare('SELECT unit_price, prorated_tax, true_total_cost FROM auction_items WHERE id = ?').get('item-vrec-1');
    const saleAfter = db._raw.prepare('SELECT true_total_cost, net_profit, roi_pct FROM auction_sales WHERE id = ?').get('sale-vrec-1');
    assert.equal(itemAfter.unit_price, 18.49);
    assert.equal(itemAfter.prorated_tax, 0);
    assert.equal(itemAfter.true_total_cost, 18.49);
    assert.equal(saleAfter.true_total_cost, 18.49);
    assert.equal(saleAfter.net_profit, 7.76);
    assert.ok(Math.abs(saleAfter.roi_pct - (7.76 / 18.49)) < 0.0001);

    // Replay same idempotency_key succeeds idempotently
    const replayRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/vine-cost-reconcile-apply', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        preview_token: prev.preview_token,
        idempotency_key: 'idem-vine-rec-1'
      })
    }), env);
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotent_replay, true);

    // Re-applying same token with a NEW idempotency key after state changed returns 409
    const staleRes = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/v1/ebay/operations/vine-cost-reconcile-apply', {
      method: 'POST',
      headers: museHeaders(),
      body: JSON.stringify({
        preview_token: prev.preview_token,
        idempotency_key: 'idem-vine-rec-2'
      })
    }), env);
    assert.equal(staleRes.status, 409);
  });
});
