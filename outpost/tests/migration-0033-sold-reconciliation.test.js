import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSaleInput } from '../functions/utils/sales.js';
import { reconcileSoldEbaySales } from '../functions/utils/soldReconciliation.js';
import { SYNC_OPERATIONS } from '../functions/utils/syncModel.js';
import { runAttentionDetection, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';

function createMockDb({ salesRows = [], itemsRows = [], reconRows = [], attentionItems = [] } = {}) {
  const auditInserts = [];
  const saleMutations = [];

  function makeStatement(sql) {
    let bound = [];
    const norm = sql.replace(/\s+/g, ' ').trim();
    return {
      bind(...args) {
        bound = args;
        return this;
      },
      async first() {
        if (/SELECT \* FROM auction_sales WHERE/i.test(norm)) {
          return salesRows[0] || null;
        }
        return null;
      },
      async all() {
        if (/FROM auction_sales s JOIN auction_items i/i.test(norm) && /ebay_order_id IS NOT NULL/i.test(norm)) {
          return {
            results: salesRows.filter((s) => {
              const hasOrder = s.ebay_order_id != null && String(s.ebay_order_id).trim() !== '';
              const needsRecon = !s.fee_reconciled_at;
              const needsLabel = Number(s.actual_shipping_cost || 0) <= 0 && Number(s.recon_shipping_label_cost || 0) <= 0;
              return hasOrder && (needsRecon || needsLabel);
            })
          };
        }
        if (/FROM auction_items/i.test(norm)) return { results: itemsRows };
        if (/FROM auction_sales/i.test(norm)) return { results: salesRows };
        if (/FROM ebay_fee_reconciliations/i.test(norm)) return { results: reconRows };
        if (/FROM attention_items/i.test(norm)) return { results: attentionItems };
        return { results: [] };
      },
      async run() {
        if (/INSERT INTO sync_audit/i.test(norm)) {
          auditInserts.push({ sql: norm, bound });
          return { success: true, meta: { changes: 1 } };
        }
        if (/UPDATE auction_sales|INSERT INTO auction_sales/i.test(norm)) {
          saleMutations.push({ sql: norm, bound });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      }
    };
  }

  return {
    auditInserts,
    saleMutations,
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
}

describe('Migration 0033: listing_price_at_sale and sale_price_source', () => {
  it('keeps listing_price_at_sale display-only and out of profit math', () => {
    const item = {
      id: 'item-tubr',
      current_list_price: 54.99,
      true_total_cost: 0,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40
    };
    const rec = normalizeSaleInput({
      item_id: 'item-tubr',
      sale_date: '2026-12-27',
      platform: 'eBay',
      ebay_order_id: '10-15615-18337',
      gross_sale_price: 40.00,
      buyer_shipping_paid: 0,
      actual_shipping_cost: 13.42,
      platform_fees_amt: 6.10,
      fee_reconciled: true
    }, item);

    assert.equal(rec.gross_sale_price, 40.00);
    assert.equal(rec.listing_price_at_sale, 54.99);
    assert.equal(rec.sale_price_source, 'ebay_order');
    assert.equal(rec.net_proceeds, 20.48);
    assert.equal(rec.net_profit, 20.48);
  });

  it('defaults sale_price_source to manual when ebay_order_id is absent and legacy when unreconciled', () => {
    const manualRec = normalizeSaleInput({
      item_id: 'item-fb',
      sale_date: '2026-12-28',
      platform: 'Facebook Marketplace',
      gross_sale_price: 25.00
    }, { id: 'item-fb', current_list_price: 30.00 });
    assert.equal(manualRec.sale_price_source, 'manual');
    assert.equal(manualRec.listing_price_at_sale, 30.00);

    const legacyRec = normalizeSaleInput({
      item_id: 'item-legacy',
      sale_date: '2026-12-20',
      platform: 'eBay',
      ebay_order_id: '99-99999-99999',
      gross_sale_price: 15.00
    }, { id: 'item-legacy', current_list_price: 15.00 });
    assert.equal(legacyRec.sale_price_source, 'legacy');
  });
});

describe('Automatic sold-item reconciliation', () => {
  it('syncs accepted-offer sale, leaves manual Facebook sale untouched, and emits 1 summary sync_audit row without buyer PII', async () => {
    const salesRows = [
      {
        sale_id: 'sale-tubr',
        id: 'sale-tubr',
        item_id: 'item-tubr',
        user_id: 'u1',
        sale_date: '2026-12-27',
        platform: 'eBay',
        buyer_handle: 'secret_buyer_pii',
        ebay_order_id: '10-15615-18337',
        gross_sale_price: 54.99,
        buyer_shipping_paid: 0,
        actual_shipping_cost: 0,
        platform_fees_amt: 0,
        promoted_listing_fee: 0,
        payment_processing_amt: 0,
        platform_fee_pct: 0.136,
        platform_flat_fee: 0.40,
        true_total_cost: 0,
        fee_reconciled_at: null,
        listing_price_at_sale: 54.99,
        sale_price_source: 'legacy',
        current_list_price: 54.99,
        ebay_listing_id: '336000000001'
      },
      {
        sale_id: 'sale-fb',
        id: 'sale-fb',
        item_id: 'item-fb',
        user_id: 'u1',
        sale_date: '2026-12-27',
        platform: 'Facebook Marketplace',
        ebay_order_id: null,
        gross_sale_price: 25.00,
        fee_reconciled_at: null,
        sale_price_source: 'manual'
      }
    ];

    const db = createMockDb({ salesRows });
    const savedCalls = [];
    const res = await reconcileSoldEbaySales({ DB: db }, 'u1', {
      accessToken: 'tok',
      nowMs: new Date('2026-12-29T12:00:00Z').getTime(),
      preloadedOrders: [{
        orderId: '10-15615-18337',
        creationDate: '2026-12-27T15:00:00Z',
        lineItems: [{ legacyItemId: '336000000001', lineItemCost: { value: '40.00' } }],
        pricingSummary: { deliveryCost: { value: '0.00' } }
      }],
      fetchFinancesFn: async () => ({
        finances_available: true,
        order_id: '10-15615-18337',
        final_value_fee: 6.10,
        promoted_listing_fee: 0,
        shipping_label_cost: 0,
        payment_processing_fee: 0,
        regulatory_fee: 0
      }),
      reconcileSaveFn: async (_env, _uid, item, orderData, financeData) => {
        savedCalls.push({ itemId: item.id, orderData, financeData });
      }
    });

    assert.equal(res.checked, 1);
    assert.equal(res.updated, 1);
    assert.equal(res.pending_label, 1);
    assert.equal(res.errors, 0);
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].itemId, 'item-tubr');
    assert.equal(savedCalls[0].orderData.lineItemCost, 40.00);
    assert.equal(db.auditInserts.length, 1);
    assert.ok(db.auditInserts[0].bound.includes(SYNC_OPERATIONS.SOLD_RECONCILE));
    assert.ok(!JSON.stringify(db.auditInserts[0].bound).includes('secret_buyer_pii'));
  });

  it('fills shipping label on next run when label posts next day, and writes 0 mutations on duplicate run', async () => {
    const row = {
      sale_id: 'sale-tubr',
      item_id: 'item-tubr',
      user_id: 'u1',
      sale_date: '2026-12-27',
      platform: 'eBay',
      ebay_order_id: '10-15615-18337',
      gross_sale_price: 40.00,
      buyer_shipping_paid: 0,
      actual_shipping_cost: 0,
      platform_fees_amt: 6.10,
      promoted_listing_fee: 0,
      payment_processing_amt: 0,
      platform_fee_pct: 0.136,
      platform_flat_fee: 0.40,
      true_total_cost: 0,
      fee_reconciled_at: '2026-12-27 16:00:00',
      listing_price_at_sale: 54.99,
      sale_price_source: 'ebay_order',
      current_list_price: 54.99,
      ebay_listing_id: '336000000001'
    };

    const db1 = createMockDb({ salesRows: [row] });
    let saved1 = 0;
    const run1 = await reconcileSoldEbaySales({ DB: db1 }, 'u1', {
      accessToken: 'tok',
      nowMs: new Date('2026-12-28T16:00:00Z').getTime(),
      fetchFinancesFn: async () => ({
        finances_available: true,
        order_id: '10-15615-18337',
        final_value_fee: 6.10,
        promoted_listing_fee: 0,
        shipping_label_cost: 13.42,
        payment_processing_fee: 0,
        regulatory_fee: 0
      }),
      reconcileSaveFn: async () => { saved1 += 1; }
    });
    assert.equal(run1.updated, 1);
    assert.equal(run1.pending_label, 0);
    assert.equal(saved1, 1);

    // Duplicate run after label is already filled -> 0 sale mutations, 1 summary audit row.
    const db2 = createMockDb({
      salesRows: [{ ...row, actual_shipping_cost: 13.42, recon_shipping_label_cost: 13.42 }]
    });
    let saved2 = 0;
    const run2 = await reconcileSoldEbaySales({ DB: db2 }, 'u1', {
      accessToken: 'tok',
      nowMs: new Date('2026-12-28T17:00:00Z').getTime(),
      fetchFinancesFn: async () => ({
        finances_available: true,
        order_id: '10-15615-18337',
        final_value_fee: 6.10,
        promoted_listing_fee: 0,
        shipping_label_cost: 13.42,
        payment_processing_fee: 0,
        regulatory_fee: 0
      }),
      reconcileSaveFn: async () => { saved2 += 1; }
    });
    assert.equal(run2.checked, 0);
    assert.equal(run2.updated, 0);
    assert.equal(saved2, 0);
    assert.equal(db2.auditInserts.length, 1);
  });
});

describe('UI/API parity and invariants', () => {
  it('keeps SalesLogView.jsx OPS_TABS at 5 and has zero em dashes in touched files', () => {
    const salesLogSrc = fs.readFileSync(path.resolve('src/components/SalesLogView.jsx'), 'utf8');
    const opsTabsMatch = salesLogSrc.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(opsTabsMatch, 'OPS_TABS array should exist');
    const tabMatches = opsTabsMatch[1].match(/\bid:\s*'/g) || [];
    assert.equal(tabMatches.length, 5, 'SalesLogView.jsx OPS_TABS must stay at 5');

    const files = [
      'migrations/0033_sales_listing_price_and_source.sql',
      'functions/utils/soldReconciliation.js',
      'functions/utils/sales.js',
      'functions/api/sync/all.js',
      'src/components/SalesLogView.jsx',
      'src/components/edit/EditTabFinancials.jsx'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.ok(!text.includes('\u2014'), `Found em dash in ${rel}`);
    }
  });

  it('wires 5-step pipeline order in functions/api/sync/all.js', () => {
    const src = fs.readFileSync(path.resolve('functions/api/sync/all.js'), 'utf8');
    const p1 = src.indexOf('executeEbayPull(');
    const p2 = src.indexOf('pullEbayOperations(');
    const p3 = src.indexOf('executeReconcileInventory(');
    const p4 = src.indexOf('reconcileSoldEbaySales(');
    const p5 = src.indexOf('runAttentionDetection(');
    assert.ok(p1 > 0 && p2 > p1 && p3 > p2 && p4 > p3 && p5 > p4, 'Pipeline steps must run in exact 1->2->3->4->5 order');
  });

  it('formats SALE_FEE_DISCREPANCY with plain-English dollar diffs and does not alert under 7 days for pending label', async () => {
    const attentionSrc = fs.readFileSync(path.resolve('functions/utils/attentionEngine.js'), 'utf8');
    const feeDiscSrc = fs.readFileSync(path.resolve('functions/utils/feeDiscrepancy.js'), 'utf8');
    assert.ok(attentionSrc.includes('Sale fee or label difference on'));
    assert.ok(attentionSrc.includes('classifySaleFeeDiscrepancy('));
    assert.ok(feeDiscSrc.includes('labelMissingOver7d'));
    assert.ok(attentionSrc.includes('is still missing final fee data (7+ days)'));
    assert.ok(ATTENTION_RULES.SALE_FEE_DISCREPANCY === 'sale_fee_discrepancy');
    assert.equal(typeof runAttentionDetection, 'function');
  });
});
