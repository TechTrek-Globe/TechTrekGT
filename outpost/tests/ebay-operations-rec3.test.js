import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  hasSellFulfillmentReadScope,
  hasSellFulfillmentWriteScope,
  hasSellFinancesScope,
  hasSellNegotiationReadScope,
  hasSellPaymentDisputeScope
} from '../functions/utils/ebayScopes.js';
import {
  extractFeeLinesFromTransactions,
  summarizeOrderFinancesTransactions,
  fetchEbayPostOrderReturnsProbe
} from '../functions/api/ebay/tokenHelper.js';
import {
  pullEbayOperations,
  previewFeeReconciliation,
  applyFeeReconciliation,
  previewReturnReconciliation,
  applyReturnReconciliation,
  createOffer,
  updateOffer,
  listOffers,
  MAX_TRACKING_FETCHES_PER_PULL
} from '../functions/utils/ebayOperations.js';
import { ATTENTION_RULES, evaluateAttentionRules } from '../functions/utils/attentionEngine.js';
import { onRequestGet as salesGet } from '../functions/api/sales/index.js';
import { setMuseAuthPayload } from '../functions/utils/guard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outpostRoot = path.join(__dirname, '..');

function createOpsMockDb(seed = {}) {
  const tables = {
    auction_items: (seed.auction_items || []).map(r => ({ ...r })),
    auction_sales: (seed.auction_sales || []).map(r => ({ ...r })),
    outpost_sync_settings: (seed.outpost_sync_settings || []).map(r => ({ ...r })),
    ebay_orders: (seed.ebay_orders || []).map(r => ({ ...r })),
    ebay_order_fulfillments: (seed.ebay_order_fulfillments || []).map(r => ({ ...r })),
    ebay_post_order_cases: (seed.ebay_post_order_cases || []).map(r => ({ ...r })),
    ebay_payouts: (seed.ebay_payouts || []).map(r => ({ ...r })),
    ebay_funds_snapshots: (seed.ebay_funds_snapshots || []).map(r => ({ ...r })),
    ebay_offers: (seed.ebay_offers || []).map(r => ({ ...r })),
    ebay_fee_reconciliations: (seed.ebay_fee_reconciliations || []).map(r => ({ ...r })),
    ebay_reconciliation_fee_lines: (seed.ebay_reconciliation_fee_lines || []).map(r => ({ ...r })),
    sync_audit: (seed.sync_audit || []).map(r => ({ ...r }))
  };

  function exec(sql, binds = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT .* FROM auction_sales WHERE user_id = \?/i.test(q)) {
      return { results: tables.auction_sales.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT .* FROM auction_sales s JOIN auction_items i/i.test(q) && /JOIN ebay_fee_reconciliations fr/i.test(q)) {
      const uid = binds[0];
      const out = [];
      for (const s of tables.auction_sales) {
        if (s.user_id !== uid) continue;
        const it = tables.auction_items.find(x => x.id === s.item_id && x.user_id === uid);
        const fr = tables.ebay_fee_reconciliations.find(x => x.sale_id === s.id && x.user_id === uid);
        if (!it || !fr) continue;
        out.push({
          ...s,
          item_name: it.item_name,
          sku: it.sku,
          recon_id: fr.id,
          fr_order_id: fr.ebay_order_id,
          final_value_fee: fr.final_value_fee,
          fr_promoted_listing_fee: fr.promoted_listing_fee,
          shipping_label_cost: fr.shipping_label_cost,
          fr_payment_processing_fee: fr.payment_processing_fee,
          regulatory_fee: fr.regulatory_fee,
          fr_reconciled_at: fr.reconciled_at
        });
      }
      return { results: out };
    }
    if (/^SELECT .* FROM auction_sales WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.auction_sales.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT .* FROM auction_items WHERE user_id = \?/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT .* FROM auction_items WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.auction_items.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT DISTINCT ebay_order_id FROM ebay_order_fulfillments/i.test(q)) {
      return { results: [...new Set(tables.ebay_order_fulfillments.filter(r => r.user_id === binds[0]).map(r => r.ebay_order_id))].map(id => ({ ebay_order_id: id })) };
    }
    if (/^SELECT id, sale_id, ebay_order_id FROM ebay_fee_reconciliations/i.test(q)) {
      return { results: tables.ebay_fee_reconciliations.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT capabilities_json FROM ebay_funds_snapshots/i.test(q)) {
      return { results: tables.ebay_funds_snapshots.filter(r => r.user_id === binds[0]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM ebay_post_order_cases WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.ebay_post_order_cases.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT \* FROM ebay_offers WHERE id = \? AND user_id = \?$/i.test(q)) {
      return { results: tables.ebay_offers.filter(r => r.id === binds[0] && r.user_id === binds[1]).map(r => ({ ...r })) };
    }
    if (/^SELECT o\.\*,/i.test(q) && /FROM ebay_offers o/i.test(q)) {
      const uid = binds[0];
      return {
        results: tables.ebay_offers.filter(o => o.user_id === uid).map(o => {
          const it = o.item_id ? tables.auction_items.find(x => x.id === o.item_id && x.user_id === uid) : null;
          return {
            ...o,
            item_name: it?.item_name || null,
            item_sku: it?.sku || null,
            current_list_price: it?.current_list_price ?? null,
            floor_price: it?.floor_price ?? null,
            min_sell_price: it?.min_sell_price ?? null,
            true_total_cost: it?.true_total_cost ?? null,
            unit_price: it?.unit_price ?? null,
            platform_fee_pct: it?.platform_fee_pct ?? null,
            platform_flat_fee: it?.platform_flat_fee ?? null,
            ebay_promoted_rate: it?.ebay_promoted_rate ?? null,
            boost_pct: it?.boost_pct ?? null,
            buyer_shipping_cost: it?.buyer_shipping_cost ?? null,
            est_shipping_cost: it?.est_shipping_cost ?? null,
            item_listing_id: it?.ebay_listing_id ?? null
          };
        })
      };
    }
    if (/^SELECT .* FROM sync_audit/i.test(q)) {
      return {
        results: tables.sync_audit.filter(
          r => r.user_id === binds[0] && r.operation === binds[1] && r.idempotency_key === binds[2]
        )
      };
    }
    if (/^INSERT INTO ebay_orders/i.test(q)) {
      const row = {
        id: binds[0], user_id: binds[1], ebay_order_id: binds[2], legacy_order_id: binds[3],
        sale_id: binds[4], item_id: binds[5], ebay_listing_id: binds[6], sku: binds[7],
        title_snapshot: binds[8], buyer_handle: binds[9], order_created_at: binds[10],
        order_last_modified_at: binds[11], order_payment_status: binds[12],
        order_fulfillment_status: binds[13], ship_by_date: binds[14],
        max_estimated_delivery_date: binds[15], cancel_state: binds[16],
        shipping_service_code: binds[17], gross_item_amount: binds[18],
        buyer_shipping_amount: binds[19], refund_total_amount: binds[20],
        currency: binds[21], line_item_count: binds[22], raw_summary_json: binds[23]
      };
      const idx = tables.ebay_orders.findIndex(r => r.user_id === row.user_id && r.ebay_order_id === row.ebay_order_id);
      if (idx >= 0) tables.ebay_orders[idx] = { ...tables.ebay_orders[idx], ...row };
      else tables.ebay_orders.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_order_fulfillments/i.test(q)) {
      const row = {
        id: binds[0], user_id: binds[1], ebay_order_id: binds[2], fulfillment_id: binds[3],
        tracking_number: binds[4], shipping_carrier_code: binds[5], shipped_date: binds[6],
        line_items_json: binds[7]
      };
      const idx = tables.ebay_order_fulfillments.findIndex(r => r.user_id === row.user_id && r.ebay_order_id === row.ebay_order_id && r.fulfillment_id === row.fulfillment_id);
      if (idx >= 0) tables.ebay_order_fulfillments[idx] = row;
      else tables.ebay_order_fulfillments.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_post_order_cases/i.test(q)) {
      const row = {
        id: binds[0], user_id: binds[1], case_source: q.includes("'fulfillment_cancel'") ? 'fulfillment_cancel' : q.includes("'fulfillment_refund'") ? 'fulfillment_refund' : q.includes("'post_order_return'") ? 'post_order_return' : binds[2],
        external_case_id: q.includes("'fulfillment_cancel'") || q.includes("'fulfillment_refund'") || q.includes("'post_order_return'") ? binds[2] : binds[3]
      };
      const idx = tables.ebay_post_order_cases.findIndex(r => r.user_id === row.user_id && r.case_source === row.case_source && r.external_case_id === row.external_case_id);
      if (idx >= 0) tables.ebay_post_order_cases[idx] = { ...tables.ebay_post_order_cases[idx], ...row };
      else tables.ebay_post_order_cases.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_payouts/i.test(q)) {
      const row = {
        id: binds[0], user_id: binds[1], payout_id: binds[2], payout_status: binds[3],
        payout_date: binds[4], amount: binds[5], currency: binds[6],
        transaction_count: binds[7], payout_instrument: binds[8], raw_summary_json: binds[9]
      };
      const idx = tables.ebay_payouts.findIndex(r => r.user_id === row.user_id && r.payout_id === row.payout_id);
      if (idx >= 0) tables.ebay_payouts[idx] = row;
      else tables.ebay_payouts.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_funds_snapshots/i.test(q)) {
      const row = {
        user_id: binds[0], available_funds: binds[1], processing_funds: binds[2],
        funds_on_hold: binds[3], total_funds: binds[4], currency: binds[5],
        capabilities_json: binds[6], last_pull_status: binds[7],
        last_pull_error: binds[8], last_pull_subreqs: binds[9],
        synced_at: new Date().toISOString()
      };
      const idx = tables.ebay_funds_snapshots.findIndex(r => r.user_id === row.user_id);
      if (idx >= 0) tables.ebay_funds_snapshots[idx] = row;
      else tables.ebay_funds_snapshots.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_fee_reconciliations/i.test(q)) {
      const row = {
        id: binds[0], sale_id: binds[1], user_id: binds[2], ebay_order_id: binds[3],
        final_value_fee: binds[4], promoted_listing_fee: binds[5], shipping_label_cost: binds[6],
        payment_processing_fee: binds[7], regulatory_fee: binds[8], total_ebay_fees: binds[9],
        estimated_fees: binds[10], fee_delta: binds[11], reconciled_net_profit: binds[12],
        promoted_listing_rate: binds[13], promoted_listing_active: binds[14], finances_api_raw: binds[15]
      };
      const idx = tables.ebay_fee_reconciliations.findIndex(r => r.sale_id === row.sale_id);
      if (idx >= 0) tables.ebay_fee_reconciliations[idx] = { ...tables.ebay_fee_reconciliations[idx], ...row, id: tables.ebay_fee_reconciliations[idx].id };
      else tables.ebay_fee_reconciliations.push(row);
      return { results: [], meta: { changes: 1 } };
    }
    if (/^DELETE FROM ebay_reconciliation_fee_lines WHERE reconciliation_id = \? AND user_id = \?$/i.test(q)) {
      tables.ebay_reconciliation_fee_lines = tables.ebay_reconciliation_fee_lines.filter(
        r => !(r.reconciliation_id === binds[0] && r.user_id === binds[1])
      );
      return { results: [], meta: { changes: 1 } };
    }
    if (/^INSERT INTO ebay_reconciliation_fee_lines/i.test(q)) {
      tables.ebay_reconciliation_fee_lines.push({
        id: binds[0], reconciliation_id: binds[1], sale_id: binds[2], user_id: binds[3],
        ebay_order_id: binds[4], transaction_type: binds[5], fee_type: binds[6],
        amount: binds[7], description: binds[8], occurred_at: binds[9]
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE ebay_orders SET tracking_synced_at/i.test(q)) {
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE auction_sales SET platform_fees_amt = \?/i.test(q)) {
      const s = tables.auction_sales.find(r => r.id === binds[7] && r.user_id === binds[8]);
      if (s) {
        s.platform_fees_amt = binds[0];
        s.promoted_listing_fee = binds[1];
        s.payment_processing_amt = binds[2];
        s.actual_shipping_cost = binds[3];
        s.net_proceeds = binds[4];
        s.net_profit = binds[5];
        s.roi_pct = binds[6];
        s.fee_reconciled_at = new Date().toISOString();
      }
      return { results: [], meta: { changes: s ? 1 : 0 } };
    }
    if (/^DELETE FROM ebay_fee_reconciliations WHERE sale_id = \? AND user_id = \?$/i.test(q)) {
      tables.ebay_fee_reconciliations = tables.ebay_fee_reconciliations.filter(r => !(r.sale_id === binds[0] && r.user_id === binds[1]));
      return { results: [], meta: { changes: 1 } };
    }
    if (/^DELETE FROM auction_sales WHERE id = \? AND user_id = \?$/i.test(q)) {
      tables.auction_sales = tables.auction_sales.filter(r => !(r.id === binds[0] && r.user_id === binds[1]));
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE auction_items SET status = \?, actual_sell_price = NULL/i.test(q)) {
      const it = tables.auction_items.find(r => r.id === binds[4] && r.user_id === binds[5]);
      if (it) {
        it.status = binds[0];
        it.addon_cost = (it.addon_cost || 0) + binds[1];
        it.true_total_cost = (it.true_total_cost || 0) + binds[2];
        it.notes = (it.notes || '') + binds[3];
      }
      return { results: [], meta: { changes: it ? 1 : 0 } };
    }
    if (/^UPDATE ebay_post_order_cases SET local_reconciled_at/i.test(q)) {
      const c = tables.ebay_post_order_cases.find(r => r.id === binds[0] && r.user_id === binds[1]);
      if (c) c.local_reconciled_at = new Date().toISOString();
      return { results: [], meta: { changes: c ? 1 : 0 } };
    }
    if (/^INSERT INTO ebay_offers/i.test(q)) {
      if (binds[3] && tables.ebay_offers.some(r => r.user_id === binds[1] && r.source === binds[2] && r.external_offer_id === binds[3])) {
        throw new Error('UNIQUE constraint failed: ebay_offers.user_id, source, external_offer_id');
      }
      tables.ebay_offers.push({
        id: binds[0], user_id: binds[1], source: binds[2], external_offer_id: binds[3],
        item_id: binds[4], ebay_listing_id: binds[5], sku: binds[6], title_snapshot: binds[7],
        buyer_handle: binds[8], offer_price: binds[9], list_price_snapshot: binds[10],
        floor_price_snapshot: binds[11], estimated_net_profit: binds[12], quantity: binds[13],
        status: binds[14], expires_at: binds[15], notes: binds[16]
      });
      return { results: [], meta: { changes: 1 } };
    }
    if (/^UPDATE ebay_offers SET status = \?/i.test(q)) {
      const o = tables.ebay_offers.find(r => r.id === binds[6] && r.user_id === binds[7]);
      if (o) {
        o.status = binds[0];
        o.offer_price = binds[1];
        o.estimated_net_profit = binds[2];
        o.expires_at = binds[3];
        o.notes = binds[4];
        o.buyer_handle = binds[5];
      }
      return { results: [], meta: { changes: o ? 1 : 0 } };
    }
    if (/^INSERT INTO sync_audit/i.test(q)) {
      tables.sync_audit.push({
        id: binds[0],
        operation_id: binds[1],
        phase: binds[2],
        user_id: binds[3],
        item_id: binds[4],
        actor: binds[7],
        operation: binds[8],
        idempotency_key: binds[15],
        payload_hash: binds[16],
        result: binds[18]
      });
      return { results: [], meta: { changes: 1 } };
    }
    return { results: [], meta: { changes: 0 } };
  }

  return {
    tables,
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) { bound = args; return this; },
        async all() { return exec(sql, bound); },
        async first() { return exec(sql, bound).results[0] || null; },
        async run() { return exec(sql, bound); },
        _exec() { return exec(sql, bound); }
      };
    },
    async batch(stmts) {
      return stmts.map(s => s._exec());
    }
  };
}

describe('Recommendation #3 (Phase 3A): Offers, Shipping, Returns & Fees', () => {
  it('performs token-exact OAuth scope checks without substring leakage', () => {
    const readonlyOnly = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly https://api.ebay.com/oauth/api_scope/sell.finances';
    assert.equal(hasSellFulfillmentReadScope(readonlyOnly), true);
    assert.equal(hasSellFulfillmentWriteScope(readonlyOnly), false);
    assert.equal(hasSellFinancesScope(readonlyOnly), true);
    assert.equal(hasSellNegotiationReadScope(readonlyOnly), false);
    assert.equal(hasSellPaymentDisputeScope(readonlyOnly), false);

    const negScope = 'https://api.ebay.com/oauth/api_scope/sell.negotiation.readonly';
    assert.equal(hasSellNegotiationReadScope(negScope), true);
    assert.equal(hasSellPaymentDisputeScope('https://api.ebay.com/oauth/api_scope/sell.payment.dispute'), true);
  });

  it('extracts normalized deterministic fee lines and separates shipping label from fee_delta', () => {
    const txns = [
      {
        transactionId: 't1',
        transactionType: 'SALE',
        transactionDate: '2026-12-13T12:00:00Z',
        totalFeeBasisAmount: { value: '32.12' },
        orderLineItems: [{
          marketplaceFees: [
            { feeType: 'FINAL_VALUE_FEE', amount: { value: '4.93' } },
            { feeType: 'REGULATORY_OPERATING_FEE', amount: { value: '0.20' } }
          ]
        }]
      },
      {
        transactionId: 't2',
        transactionType: 'SHIPPING_LABEL',
        transactionDate: '2026-12-13T14:00:00Z',
        amount: { value: '8.53' }
      }
    ];
    const summary = summarizeOrderFinancesTransactions('02-15578-62938', txns);
    assert.equal(summary.final_value_fee, 4.93);
    assert.equal(summary.regulatory_fee, 0.20);
    assert.equal(summary.shipping_label_cost, 8.53);
    assert.equal(summary.total_ebay_fees, 13.66);

    const lines = extractFeeLinesFromTransactions(txns, {
      reconciliationId: 'recon-1',
      saleId: 'sale-1',
      userId: 'u1',
      ebayOrderId: '02-15578-62938'
    });
    assert.equal(lines.length, 3);
    assert.equal(lines[0].id, 'fl-recon-1-0');
    assert.equal(lines[2].fee_type, 'SHIPPING_LABEL');
    assert.equal(lines[2].amount, 8.53);
  });

  it('sends Authorization: IAF header on Post-Order API v2 probe and fails loudly on 403', async () => {
    const origFetch = globalThis.fetch;
    let seenAuth = '';
    globalThis.fetch = async (url, opts) => {
      seenAuth = opts?.headers?.Authorization || '';
      return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
    };
    try {
      const res = await fetchEbayPostOrderReturnsProbe({}, 'tok-xyz');
      assert.equal(seenAuth, 'IAF tok-xyz');
      assert.equal(res.available, false);
      assert.equal(res.capability, 'unavailable_scope_or_app_approval');
      assert.equal(res.status, 403);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('pulls operations idempotently, caps tracking fetches at 6, populates fee lines without duplicates, and isolates sync timestamps', async () => {
    const db = createOpsMockDb({
      outpost_sync_settings: [{ user_id: 'u1', last_ebay_sync_at: '2026-12-22 10:00:00', ebay_auto_sync: 1 }],
      auction_items: [{ id: 'it-1', user_id: 'u1', sku: 'OP-1', ebay_listing_id: '111222333444', item_name: 'Widget' }],
      auction_sales: [{
        id: 'sale-2f09b972', user_id: 'u1', item_id: 'it-1', ebay_order_id: '02-15578-62938',
        gross_sale_price: 25.17, buyer_shipping_paid: 6.95, actual_shipping_cost: 0,
        platform_fees_amt: 3.82, promoted_listing_fee: 0, true_total_cost: 17.94, platform: 'eBay'
      }]
    });

    let trackingCalls = 0;
    const origFetch = globalThis.fetch;
    const sampleOrders = Array.from({ length: 8 }, (_, idx) => ({
      orderId: idx === 0 ? '02-15578-62938' : `99-00000-0000${idx}`,
      orderPaymentStatus: 'PAID',
      orderFulfillmentStatus: 'FULFILLED',
      creationDate: '2026-12-13T10:00:00Z',
      lastModifiedDate: '2026-12-13T12:00:00Z',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      buyer: { username: `buyer_${idx}` },
      pricingSummary: { deliveryCost: { value: '6.95' }, total: { currency: 'USD' } },
      lineItems: [{ legacyItemId: idx === 0 ? '111222333444' : `999${idx}`, lineItemCost: { value: '25.17' }, title: 'Widget' }]
    }));
    const sampleTxns = [
      {
        transactionId: 'tx1', transactionType: 'SALE', orderId: '02-15578-62938',
        totalFeeBasisAmount: { value: '32.12' },
        orderLineItems: [{ marketplaceFees: [{ feeType: 'FINAL_VALUE_FEE', amount: { value: '5.13' } }] }]
      },
      {
        transactionId: 'tx2', transactionType: 'SHIPPING_LABEL', orderId: '02-15578-62938',
        amount: { value: '8.53' }
      }
    ];

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/shipping_fulfillment')) {
        trackingCalls++;
        return new Response(JSON.stringify({
          fulfillments: [{ fulfillmentId: 'f1', shipmentTrackingNumber: `9400111${trackingCalls}`, shippingCarrierCode: 'USPS', shippedDate: '2026-12-14T10:00:00Z' }]
        }), { status: 200 });
      }
      if (u.includes('/sell/fulfillment/v1/order')) {
        return new Response(JSON.stringify({ orders: sampleOrders, total: sampleOrders.length }), { status: 200 });
      }
      if (u.includes('/sell/finances/v1/transaction')) {
        return new Response(JSON.stringify({ transactions: sampleTxns, total: sampleTxns.length }), { status: 200 });
      }
      if (u.includes('/sell/finances/v1/payout')) {
        return new Response(JSON.stringify({ payouts: [{ payoutId: 'P1', payoutStatus: 'SUCCEEDED', amount: { value: '18.46', currency: 'USD' }, payoutDate: '2026-12-15T10:00:00Z', transactionCount: 2 }] }), { status: 200 });
      }
      if (u.includes('/sell/finances/v1/seller_funds_summary')) {
        return new Response(JSON.stringify({ availableFunds: { value: '10.00' }, processingFunds: { value: '8.46' }, fundsOnHold: { value: '0' }, totalFunds: { value: '18.46', currency: 'USD' } }), { status: 200 });
      }
      if (u.includes('/post-order/v2/return/search')) {
        return new Response('forbidden', { status: 403 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const env = { DB: db, JWT_SECRET: 'test-secret-rec3' };
      const first = await pullEbayOperations(env, 'u1', { accessToken: 'tok', skipAttentionRefresh: true });
      assert.equal(first.status, 'success');
      assert.equal(trackingCalls, MAX_TRACKING_FETCHES_PER_PULL);
      assert.equal(first.capabilities.post_order_returns, 'unavailable_scope_or_app_approval');
      assert.equal(db.tables.ebay_reconciliation_fee_lines.length, 2);
      // Mandatory Adjustment #4: sync settings timestamp NEVER touched
      assert.equal(db.tables.outpost_sync_settings[0].last_ebay_sync_at, '2026-12-22 10:00:00');
      // auction_sales NEVER silently overwritten during pull
      assert.equal(db.tables.auction_sales[0].actual_shipping_cost, 0);

      // Repeat pull: fee lines remain idempotent (still 2, not 4!)
      await pullEbayOperations(env, 'u1', { accessToken: 'tok', skipAttentionRefresh: true });
      assert.equal(db.tables.ebay_reconciliation_fee_lines.length, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('enforces preview-first HMAC tokens and atomic updates for fee reconciliation', async () => {
    const db = createOpsMockDb({
      auction_items: [{ id: 'it-1', user_id: 'u1', sku: 'OP-1', item_name: 'Card' }],
      auction_sales: [{
        id: 'sale-2f09b972', user_id: 'u1', item_id: 'it-1', ebay_order_id: '02-15578-62938',
        sale_date: '2026-12-13', gross_sale_price: 25.17, buyer_shipping_paid: 6.95,
        actual_shipping_cost: 0, platform_fees_amt: 3.82, payment_processing_amt: 0,
        promoted_listing_fee: 0, net_proceeds: 28.30, true_total_cost: 17.94,
        net_profit: 10.36, roi_pct: 0.5775, platform: 'eBay'
      }],
      ebay_fee_reconciliations: [{
        id: 'recon-1', sale_id: 'sale-2f09b972', user_id: 'u1', ebay_order_id: '02-15578-62938',
        final_value_fee: 5.13, regulatory_fee: 0, promoted_listing_fee: 0,
        payment_processing_fee: 0, shipping_label_cost: 8.53
      }]
    });
    const env = { DB: db, JWT_SECRET: 'test-secret-rec3' };

    const missingTok = await applyFeeReconciliation(env, 'u1', 'jon_ui', {});
    assert.equal(missingTok.ok, false);
    assert.equal(missingTok.status, 400);

    const preview = await previewFeeReconciliation(env, 'u1', 'jon_ui', {});
    assert.equal(preview.count, 1);
    assert.equal(preview.candidates[0].after.actual_shipping_cost, 8.53);
    assert.equal(preview.candidates[0].after.platform_fees_amt, 5.13);
    assert.equal(preview.candidates[0].after.net_proceeds, 18.46);
    assert.equal(preview.candidates[0].after.net_profit, 0.52);

    // Drift detection -> 409 stale
    db.tables.auction_sales[0].actual_shipping_cost = 1.00;
    const stale = await applyFeeReconciliation(env, 'u1', 'jon_ui', { preview_token: preview.preview_token });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);

    // Fresh preview -> apply cleanly
    db.tables.auction_sales[0].actual_shipping_cost = 0;
    const fresh = await previewFeeReconciliation(env, 'u1', 'jon_ui', {});
    const applied = await applyFeeReconciliation(env, 'u1', 'jon_ui', {
      preview_token: fresh.preview_token,
      idempotency_key: 'idem-1'
    });
    assert.equal(applied.ok, true);
    assert.equal(db.tables.auction_sales[0].net_proceeds, 18.46);
    assert.equal(db.tables.auction_sales[0].actual_shipping_cost, 8.53);
    assert.equal(db.tables.sync_audit.length, 1);

    // Exact idempotent replay with same key & payload
    const replay = await applyFeeReconciliation(env, 'u1', 'jon_ui', {
      preview_token: fresh.preview_token,
      idempotency_key: 'idem-1'
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.body.idempotent_replay, true);

    // Mismatched payload with same idempotency_key -> 409 conflict
    const mismatch = await applyFeeReconciliation(env, 'u1', 'jon_ui', {
      preview_token: fresh.preview_token,
      selected_sale_ids: ['other-sale'],
      idempotency_key: 'idem-1'
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.code, 'IDEMPOTENCY_KEY_CONFLICT');
  });

  it('settles returns locally via preview token without eBay calls and adds shipping loss to COGS', async () => {
    const db = createOpsMockDb({
      auction_items: [{ id: 'it-1', user_id: 'u1', sku: 'OP-1', item_name: 'Ball', status: 'Sold', addon_cost: 0, true_total_cost: 20, notes: '' }],
      auction_sales: [{ id: 'sale-1', user_id: 'u1', item_id: 'it-1', gross_sale_price: 50, net_profit: 20 }],
      ebay_post_order_cases: [{ id: 'case-1', user_id: 'u1', case_type: 'return', case_status: 'OPEN', ebay_order_id: '11-22222-33333', sale_id: 'sale-1', item_id: 'it-1', refund_amount: 50, claim_amount: 50 }]
    });
    const env = { DB: db, JWT_SECRET: 'test-secret-rec3' };

    const missing = await applyReturnReconciliation(env, 'u1', 'jon_ui', { case_id: 'case-1' });
    assert.equal(missing.status, 400);

    const prev = await previewReturnReconciliation(env, 'u1', 'jon_ui', { case_id: 'case-1', target_status: 'Available', shipping_loss: 6.95 });
    assert.equal(prev.ok, true);
    assert.equal(prev.body.item_effect.true_total_cost_after, 26.95);

    const res = await applyReturnReconciliation(env, 'u1', 'jon_ui', {
      case_id: 'case-1', target_status: 'Available', shipping_loss: 6.95, preview_token: prev.body.preview_token
    });
    assert.equal(res.ok, true);
    assert.equal(db.tables.auction_sales.length, 0);
    assert.equal(db.tables.auction_items[0].status, 'Available');
    assert.equal(db.tables.auction_items[0].true_total_cost, 26.95);
    assert.ok(db.tables.ebay_post_order_cases[0].local_reconciled_at);
  });

  it('tracks manual offers with floor checks, duplicate external ID rejection, and status updates', async () => {
    const db = createOpsMockDb({
      auction_items: [{
        id: 'it-1', user_id: 'u1', sku: 'OP-1', item_name: 'Jersey',
        current_list_price: 100, floor_price: 75, true_total_cost: 30,
        platform_fee_pct: 0.1325, platform_flat_fee: 0.40, buyer_shipping_cost: 6.95, est_shipping_cost: 6.95
      }]
    });
    const env = { DB: db, JWT_SECRET: 'test-secret-rec3' };

    const created = await createOffer(env, 'u1', 'jon_ui', {
      item_id: 'it-1', offer_price: 60, buyer_handle: 'fan_1', external_offer_id: 'ext-1', expires_at: '2026-12-23T12:00:00Z'
    });
    assert.equal(created.ok, true);
    assert.equal(created.body.offer.below_floor, true);

    await assert.rejects(
      () => createOffer(env, 'u1', 'jon_ui', { item_id: 'it-1', offer_price: 62, external_offer_id: 'ext-1' }),
      /UNIQUE constraint/
    );

    const upd = await updateOffer(env, 'u1', 'jon_ui', created.body.offer.id, { status: 'declined' });
    assert.equal(upd.ok, true);
    const listed = await listOffers(db, 'u1');
    assert.equal(listed.offers[0].status, 'declined');
  });

  it('evaluates all 8 Recommendation #3 Attention Queue rules and skips cleanly on failed ops refresh', () => {
    const nowMs = Date.parse('2026-12-22T15:00:00Z');
    const { findings, evaluatedRules } = evaluateAttentionRules({
      items: [],
      sales: [
        { id: 's1', platform: 'eBay', item_id: 'it1', ebay_order_id: 'ord-refund', platform_fees_amt: 3.82, actual_shipping_cost: 0, fee_reconciled_at: '2026-12-14', sale_date: '2026-12-13' }
      ],
      opsTablesAvailable: true,
      opsOrders: [
        { ebay_order_id: 'ord-over', order_payment_status: 'PAID', order_fulfillment_status: 'NOT_STARTED', cancel_state: 'NONE_REQUESTED', ship_by_date: '2026-12-21T15:00:00Z', sale_id: 'sx' },
        { ebay_order_id: 'ord-soon', order_payment_status: 'PAID', order_fulfillment_status: 'NOT_STARTED', cancel_state: 'NONE_REQUESTED', ship_by_date: '2026-12-22T20:00:00Z', sale_id: null, order_created_at: '2026-12-22T10:00:00Z' },
        { ebay_order_id: 'ord-notrk', order_payment_status: 'PAID', order_fulfillment_status: 'FULFILLED', cancel_state: 'NONE_REQUESTED', ship_by_date: '2026-12-20T10:00:00Z', sale_id: 'sy' },
        { ebay_order_id: 'ord-refund', order_payment_status: 'PARTIALLY_REFUNDED', order_fulfillment_status: 'FULFILLED', cancel_state: 'NONE_REQUESTED', refund_total_amount: 10, sale_id: 's1', ship_by_date: '2026-12-10T10:00:00Z' }
      ],
      opsFulfillments: [],
      opsCases: [
        { id: 'c1', case_source: 'post_order_return', external_case_id: 'r1', case_type: 'return', case_status: 'WAITING_FOR_SELLER_RESPONSE', requires_action: 1, ebay_order_id: 'ord-r1' }
      ],
      opsOffers: [
        { id: 'ofr1', status: 'open', offer_price: 55, expires_at: '2026-12-22T20:00:00Z' }
      ],
      opsRecons: [
        { sale_id: 's1', final_value_fee: 5.13, regulatory_fee: 0, shipping_label_cost: 8.53 }
      ],
      mode: 'd1_only',
      nowMs
    });

    const firedRules = new Set(findings.map(f => f.rule));
    for (const r of [
      ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE,
      ATTENTION_RULES.ORDER_SHIP_BY_SOON,
      ATTENTION_RULES.ORDER_SHIPPED_MISSING_TRACKING,
      ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION,
      ATTENTION_RULES.REFUND_NOT_REFLECTED_IN_OUTPOST,
      ATTENTION_RULES.OFFER_EXPIRING_SOON,
      ATTENTION_RULES.SALE_FEE_DISCREPANCY,
      ATTENTION_RULES.UNMATCHED_EBAY_ORDER
    ]) {
      assert.ok(evaluatedRules.has(r), `Expected ${r} to be evaluated`);
      assert.ok(firedRules.has(r), `Expected ${r} to fire`);
    }

    const failedRun = evaluateAttentionRules({
      items: [], sales: [], opsTablesAvailable: true, opsRefreshError: new Error('timeout'), mode: 'full', nowMs
    });
    assert.equal(failedRun.evaluatedRules.has(ATTENTION_RULES.ORDER_SHIP_BY_OVERDUE), false);
  });

  it('maps WAITING_FOR_RETURN_LABEL to requires_action=1 (Critical) and keeps READY_FOR_SHIPPING at requires_action=0', async () => {
    const capturedCases = [];
    const mockDb = createOpsMockDb({
      outpost_sync_settings: [{ user_id: 'u1', last_ebay_sync_at: '2026-12-22 10:00:00', ebay_auto_sync: 1 }]
    });
    const origPrepare = mockDb.prepare.bind(mockDb);
    mockDb.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (/^INSERT INTO ebay_post_order_cases/i.test(sql.replace(/\s+/g, ' ').trim()) && sql.includes("'post_order_return'")) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          capturedCases.push({
            external_case_id: args[2],
            ebay_order_id: args[3],
            case_status: args[7],
            requires_action: args[8],
            claim_amount: args[10]
          });
          return origBind(...args);
        };
      }
      return stmt;
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/sell/fulfillment/v1/order')) return new Response(JSON.stringify({ orders: [], total: 0 }), { status: 200 });
      if (u.includes('/sell/finances/v1/transaction')) return new Response(JSON.stringify({ transactions: [], total: 0 }), { status: 200 });
      if (u.includes('/sell/finances/v1/payout')) return new Response(JSON.stringify({ payouts: [] }), { status: 200 });
      if (u.includes('/sell/finances/v1/seller_funds_summary')) return new Response(JSON.stringify({ availableFunds: { value: '0' }, processingFunds: { value: '0' }, fundsOnHold: { value: '104.34' }, totalFunds: { value: '104.34' } }), { status: 200 });
      if (u.includes('/post-order/v2/return/search')) {
        return new Response(JSON.stringify({
          members: [
            { returnId: 'ret-label', orderId: '11-15547-57816', status: 'WAITING_FOR_RETURN_LABEL', sellerTotalRefund: { estimatedRefundAmount: { value: '63.20' } } },
            { returnId: 'ret-ship', orderId: '26-15526-34901', status: 'READY_FOR_SHIPPING', sellerTotalRefund: { estimatedRefundAmount: { value: '41.14' } } }
          ]
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const pullRes = await pullEbayOperations({ DB: mockDb, JWT_SECRET: 'test-secret' }, 'u1', {
        accessToken: 'tok',
        skipAttentionRefresh: true
      });
      assert.equal(pullRes.pillar_status.post_order_returns.ok, true);
      const labelCase = capturedCases.find(c => c.ebay_order_id === '11-15547-57816');
      const shipCase = capturedCases.find(c => c.ebay_order_id === '26-15526-34901');
      assert.ok(labelCase, 'Expected WAITING_FOR_RETURN_LABEL case row');
      assert.ok(shipCase, 'Expected READY_FOR_SHIPPING case row');
      assert.equal(labelCase.requires_action, 1);
      assert.equal(shipCase.requires_action, 0);

      const { findings } = evaluateAttentionRules({
        items: [],
        sales: [],
        opsTablesAvailable: true,
        opsCases: [
          { id: 'c1', case_source: 'post_order_return', external_case_id: 'ret-label', case_type: 'return', case_status: 'WAITING_FOR_RETURN_LABEL', requires_action: 1, ebay_order_id: '11-15547-57816' },
          { id: 'c2', case_source: 'post_order_return', external_case_id: 'ret-ship', case_type: 'return', case_status: 'READY_FOR_SHIPPING', requires_action: 0, ebay_order_id: '26-15526-34901' }
        ],
        mode: 'd1_only',
        nowMs: Date.parse('2026-12-22T18:00:00Z')
      });
      const openCaseFindings = findings.filter(f => f.rule === ATTENTION_RULES.OPEN_RETURN_OR_CANCEL_ACTION);
      assert.equal(openCaseFindings.length, 1);
      assert.equal(openCaseFindings[0].severity, 'critical');
      assert.equal(openCaseFindings[0].evidence.ebay_order_id, '11-15547-57816');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('prevents GET /api/sales row fan-out across multi-shipment orders via correlated subqueries', async () => {
    const capturedSql = [];
    const mockDb = {
      prepare(sql) {
        capturedSql.push(sql);
        let bound = [];
        return {
          bind(...args) { bound = args; return this; },
          async first() {
            return { total_count: 1, total_gross: 50, total_net_proceeds: 40, total_cost: 20, total_net_profit: 20, avg_days_to_sell: 5 };
          },
          async all() {
            if (sql.includes('ORDER BY s.sale_date DESC')) {
              return {
                results: [{
                  id: 'sale-multi',
                  ebay_order_id: '01-99999-88888',
                  final_value_fee: 7.25,
                  shipping_label_cost: 6.50,
                  tracking_number: '9400111899562000000002',
                  shipping_carrier_code: 'USPS'
                }]
              };
            }
            return { results: [] };
          },
          _sql: sql,
          _bound: bound
        };
      },
      async batch(stmts) {
        return [
          { results: [await stmts[0].first()] },
          await stmts[1].all()
        ];
      }
    };
    const req = new Request('https://techtrekgt.com/api/sales?page=1&limit=50', {
      headers: { 'X-Muse-Api-Key': 'test-muse' }
    });
    setMuseAuthPayload(req, { userId: 'u1', email: 'owner@test.local', role: 'user' });
    const res = await salesGet({ request: req, env: { DB: mockDb, JWT_SECRET: 'sec' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sales.length, 1);
    assert.equal(body.sales[0].final_value_fee, 7.25);
    assert.equal(body.sales[0].shipping_label_cost, 6.50);
    assert.equal(body.sales[0].tracking_number, '9400111899562000000002');
    const rowSql = capturedSql.find(s => s.includes('tracking_number'));
    assert.ok(rowSql, 'Expected enriched GET /api/sales query to project tracking_number');
    assert.equal(rowSql.includes('LEFT JOIN ebay_order_fulfillments'), false, 'Must never raw LEFT JOIN ebay_order_fulfillments');
    assert.ok(rowSql.includes('LIMIT 1) AS tracking_number'), 'Must use correlated LIMIT 1 subquery for tracking_number');
    assert.ok(rowSql.includes('LIMIT 1) AS shipping_carrier_code'), 'Must use correlated LIMIT 1 subquery for shipping_carrier_code');
  });

  it('contains zero em dashes and zero bare Sync button labels across Rec #3 files', () => {
    const files = [
      'migrations/0025_operations_orders_cases_payouts_offers.sql',
      'functions/utils/ebayOperations.js',
      'functions/api/ebay/operations.js',
      'src/components/operations/ShippingQueueTab.jsx',
      'src/components/operations/ReturnsCasesTab.jsx',
      'src/components/operations/FeesPayoutsTab.jsx',
      'src/components/operations/OffersWatchlistTab.jsx',
      'src/components/operations/FeeReconcilePreviewModal.jsx',
      'src/components/operations/ReturnReconcilePreviewModal.jsx'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(text.includes('\u2014'), false, `Em dash found in ${rel}`);
      if (rel.startsWith('src/components/operations/')) {
        assert.equal(/>\s*Sync\s*</.test(text), false, `Bare Sync label found in ${rel}`);
      }
    }
  });
});
