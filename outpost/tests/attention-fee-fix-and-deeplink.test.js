import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import worker from '../src/worker.js';
import { encryptToken } from '../functions/utils/tokenCrypto.js';
import {
  classifySaleFeeDiscrepancy,
  loadSaleAuditDiscrepancyContext,
  sanitizeAutoCheckReason,
  formatAutoCheckExplanation
} from '../functions/utils/feeDiscrepancy.js';
import { reconcileSoldEbaySales } from '../functions/utils/soldReconciliation.js';
import { runAttentionDetection, getAttentionQueue, ATTENTION_RULES } from '../functions/utils/attentionEngine.js';
import {
  getOperationsSummary,
  getOperationsPayoutsAndFees,
  previewFeeReconciliation,
  applyFeeReconciliation
} from '../functions/utils/ebayOperations.js';
import { buildFeesDeepLink, resolveAttentionOpenTarget, formatEvidenceEntries } from '../src/utils/attentionHelpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const financeSchema = fs.readFileSync(path.join(__dirname, '../../finance/schema.sql'), 'utf8');
const auctionSchema = fs.readFileSync(path.join(__dirname, '../auction-schema.sql'), 'utf8');

const USER_ID = 'usr-feefix-1';
const SECRET = 'test-feefix-secret-32-bytes-long!';
const MUSE_KEY = 'muse-feefix-test-key';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(financeSchema);
  db.exec(auctionSchema);
  return {
    _raw: db,
    async batch(statements) {
      const out = [];
      for (const stmt of statements) {
        if (typeof stmt.all === 'function') out.push(await stmt.all());
        else if (typeof stmt.run === 'function') out.push(await stmt.run());
      }
      return out;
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

function seedItemAndSale(db, {
  itemId,
  sku,
  itemName,
  saleId,
  saleDate,
  orderId = null,
  gross = 50,
  fees = 7.20,
  label = 0,
  buyerHandle = 'private_buyer_handle',
  feeReconciledAt = null,
  recon = null
}) {
  db._raw.prepare(`
    INSERT INTO auction_items (
      id, user_id, invoice_id, item_name, sku, status, ebay_listing_id,
      unit_price, true_total_cost, current_list_price, actual_sell_price, platform
    ) VALUES (?, ?, 'inv-ff1', ?, ?, 'Sold', ?, 10, 10, ?, ?, 'eBay')
  `).run(itemId, USER_ID, itemName, sku, `3369${itemId.slice(-8).replace(/[^0-9]/g, '1').padEnd(8, '2')}`, gross, gross);

  const netProceeds = Number((gross - fees - label).toFixed(2));
  const netProfit = Number((netProceeds - 10).toFixed(2));
  db._raw.prepare(`
    INSERT INTO auction_sales (
      id, user_id, item_id, sale_date, platform, buyer_handle, ebay_order_id,
      gross_sale_price, buyer_shipping_paid, actual_shipping_cost,
      platform_fees_amt, payment_processing_amt, promoted_listing_fee,
      net_proceeds, true_total_cost, net_profit, roi_pct, fee_reconciled_at
    ) VALUES (?, ?, ?, ?, 'eBay', ?, ?, ?, 0, ?, ?, 0, 0, ?, 10, ?, ?, ?)
  `).run(
    saleId, USER_ID, itemId, saleDate, buyerHandle, orderId,
    gross, label, fees, netProceeds, netProfit, netProfit / 10, feeReconciledAt
  );

  if (recon) {
    db._raw.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee, total_ebay_fees,
        estimated_fees, fee_delta, reconciled_net_profit, finances_api_raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `recon-${saleId}`,
      saleId,
      USER_ID,
      orderId || 'unknown',
      recon.final_value_fee ?? 0,
      recon.promoted_listing_fee ?? 0,
      recon.shipping_label_cost ?? 0,
      recon.payment_processing_fee ?? 0,
      recon.regulatory_fee ?? 0,
      recon.total_ebay_fees ?? Number(((recon.final_value_fee ?? 0) + (recon.regulatory_fee ?? 0) + (recon.shipping_label_cost ?? 0)).toFixed(2)),
      fees,
      0,
      recon.reconciled_net_profit ?? netProfit,
      JSON.stringify(recon.raw ?? { transaction_count: 2 })
    );
  }
}

describe('Attention Fee/Label Discrepancy Fix Path, Lockstep Counts & Deep Linking', () => {
  let db;
  let env;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    db = createMockD1();
    db._raw.prepare(`
      INSERT INTO users (id, email, password_hash, name, status, token_version)
      VALUES (?, 'feefix@techtrekgt.com', 'hash', 'Owner', 'Active', 1)
    `).run(USER_ID);
    db._raw.prepare(`
      INSERT INTO auction_invoices (id, user_id, invoice_ref, base_total, date_acquired)
      VALUES ('inv-ff1', ?, 'INV-FF1', 100, '2026-10-01')
    `).run(USER_ID);
    const encAccess = await encryptToken('mock-ff-access-token', SECRET);
    const encRefresh = await encryptToken('mock-ff-refresh-token', SECRET);
    db._raw.prepare(`
      INSERT INTO ebay_oauth_tokens (id, user_id, access_token, refresh_token, access_token_exp, refresh_token_exp, scopes)
      VALUES ('eot-ff1', ?, ?, ?, datetime('now', '+1 hour'), datetime('now', '+30 days'), ?)
    `).run(USER_ID, encAccess, encRefresh, 'https://api.ebay.com/oauth/api_scope/sell.finances');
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

  it('AC1: resolves all 5 discrepancy warnings via Fix now preview/apply or manual label/no-label with lockstep Resolved & variance counts', async () => {
    const nowMs = new Date('2026-12-29T18:00:00Z').getTime();

    // 1. Drift sale with label present -> resolve via preview/apply
    seedItemAndSale(db, {
      itemId: 'item-1', sku: 'OP-FF-0001', itemName: 'Signed Bat One',
      saleId: 'sale-ff-1', saleDate: '2026-12-10', orderId: '01-11111-11111',
      gross: 100, fees: 8.00, label: 5.00, buyerHandle: 'buyer_secret_1',
      feeReconciledAt: '2026-12-11 10:00:00',
      recon: { final_value_fee: 13.60, regulatory_fee: 0.40, shipping_label_cost: 9.25, reconciled_net_profit: 66.75 }
    });
    // 2. Drift sale with label present -> resolve via preview/apply
    seedItemAndSale(db, {
      itemId: 'item-2', sku: 'OP-FF-0002', itemName: 'Vintage Glove Two',
      saleId: 'sale-ff-2', saleDate: '2026-12-12', orderId: '02-22222-22222',
      gross: 80, fees: 6.00, label: 6.00, buyerHandle: 'buyer_secret_2',
      feeReconciledAt: '2026-12-13 10:00:00',
      recon: { final_value_fee: 10.88, regulatory_fee: 0.32, shipping_label_cost: 8.50, reconciled_net_profit: 50.30 }
    });
    // 3. Label missing 7+ days -> resolve via manual label cost entry
    seedItemAndSale(db, {
      itemId: 'item-3', sku: 'OP-FF-0003', itemName: 'Mystery Box Three',
      saleId: 'sale-ff-3', saleDate: '2026-12-10', orderId: '03-33333-33333',
      gross: 60, fees: 8.50, label: 0, buyerHandle: 'buyer_secret_3',
      feeReconciledAt: '2026-12-11 10:00:00',
      recon: { final_value_fee: 8.50, regulatory_fee: 0, shipping_label_cost: 0, reconciled_net_profit: 41.50 }
    });
    // 4. Label missing 7+ days -> resolve via "No label bought" choice
    seedItemAndSale(db, {
      itemId: 'item-4', sku: 'OP-FF-0004', itemName: 'Local Pickup Item Four',
      saleId: 'sale-ff-4', saleDate: '2026-12-11', orderId: '04-44444-44444',
      gross: 45, fees: 6.50, label: 0, buyerHandle: 'buyer_secret_4',
      feeReconciledAt: '2026-12-12 10:00:00',
      recon: { final_value_fee: 6.50, regulatory_fee: 0, shipping_label_cost: 0, reconciled_net_profit: 28.50 }
    });
    // 5. Missing final fee data 7+ days (no order id, no fees) -> resolve via manual fee/label entry
    seedItemAndSale(db, {
      itemId: 'item-5', sku: 'OP-FF-0005', itemName: 'Signed Photo Five',
      saleId: 'sale-ff-5', saleDate: '2026-12-09', orderId: null,
      gross: 50, fees: 0, label: 0, buyerHandle: 'buyer_secret_5',
      feeReconciledAt: null,
      recon: null
    });

    await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs });

    const q0 = await getAttentionQueue(db, USER_ID, { status: 'open', rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY });
    const p0 = await getOperationsPayoutsAndFees(db, USER_ID, nowMs);
    const s0 = await getOperationsSummary(db, USER_ID, nowMs);

    assert.equal(q0.items.length, 5, 'Expected 5 open Attention fee warnings');
    assert.equal(p0.fee_variances.length, 5, 'Fees & Payouts variance list must match Attention count (5)');
    assert.equal(s0.counts.fee_drift_sales, 5, 'Summary badge count must match Attention count (5)');

    // Card titles carry item name + sale date, keep order ID in evidence, and zero buyer handles.
    for (const card of q0.items) {
      assert.equal(/buyer_secret_/.test(card.title), false, 'Title must never contain buyer handle');
      assert.ok(/\d{4}-\d{2}-\d{2}/.test(card.title), `Title must include sale date: ${card.title}`);
      assert.ok(card.evidence.summary.startsWith('Automatic check could not finish this one because '), 'Card must explain auto-check reason');
      assert.equal(/\bHTTP\s*\d{3}\b/i.test(card.evidence.summary), false);
    }

    // Resolve #1 and #2 via existing preview-token/idempotency path
    const prev1 = await previewFeeReconciliation(env, USER_ID, 'jon_ui', { sale_ids: ['sale-ff-1'], refresh_finances: false });
    assert.equal(prev1.candidates.length, 1);
    assert.equal(prev1.sale_statuses[0].status, 'actuals_found');
    const app1 = await applyFeeReconciliation(env, USER_ID, 'jon_ui', {
      preview_token: prev1.preview_token,
      selected_sale_ids: ['sale-ff-1'],
      idempotency_key: 'idem-ff-1'
    });
    assert.equal(app1.ok, true);

    const prev2 = await previewFeeReconciliation(env, USER_ID, 'jon_ui', { sale_ids: ['sale-ff-2'], refresh_finances: false });
    const app2 = await applyFeeReconciliation(env, USER_ID, 'jon_ui', {
      preview_token: prev2.preview_token,
      selected_sale_ids: ['sale-ff-2'],
      idempotency_key: 'idem-ff-2'
    });
    assert.equal(app2.ok, true);

    // Verify preview for #3 returns label_missing
    const prev3 = await previewFeeReconciliation(env, USER_ID, 'jon_ui', { sale_ids: ['sale-ff-3'], refresh_finances: false });
    assert.equal(prev3.sale_statuses[0].status, 'label_missing');

    // Resolve #3 via manual label cost (writes sync_audit with owner reason)
    const put3 = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/sales/sale-ff-3', {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({
        actual_shipping_cost: 7.45,
        label_resolution: 'manual_cost',
        label_resolution_reason: 'Pirate Ship receipt #1234'
      })
    }), env);
    assert.equal(put3.status, 200);

    // Resolve #4 via "No label bought" (writes sync_audit with owner reason)
    const put4 = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/sales/sale-ff-4', {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({
        actual_shipping_cost: 0,
        label_resolution: 'no_label_bought',
        label_resolution_reason: 'Buyer picked up in person'
      })
    }), env);
    assert.equal(put4.status, 200);

    // Verify preview for #5 (no order ID) returns actuals_unavailable
    const prev5 = await previewFeeReconciliation(env, USER_ID, 'jon_ui', { sale_ids: ['sale-ff-5'], refresh_finances: false });
    assert.equal(prev5.sale_statuses[0].status, 'actuals_unavailable');

    // Resolve #5 via manual fee reconciliation
    const put5 = await worker.fetch(new Request('https://techtrekgt.com/outpost/api/sales/sale-ff-5', {
      method: 'PUT',
      headers: museHeaders(),
      body: JSON.stringify({
        platform_fees_amt: 6.80,
        actual_shipping_cost: 5.20,
        fee_reconciled: true,
        label_resolution: 'manual_cost',
        label_resolution_reason: 'Verified Seller Hub statement'
      })
    }), env);
    assert.equal(put5.status, 200);

    await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs });

    const qEnd = await getAttentionQueue(db, USER_ID, { status: 'resolved', rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY });
    const qOpenEnd = await getAttentionQueue(db, USER_ID, { status: 'open', rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY });
    const pEnd = await getOperationsPayoutsAndFees(db, USER_ID, nowMs);
    const sEnd = await getOperationsSummary(db, USER_ID, nowMs);

    assert.equal(qOpenEnd.items.length, 0);
    assert.equal(qEnd.items.length, 5, 'All 5 warnings must move to Resolved');
    assert.equal(pEnd.fee_variances.length, 0, 'Variance list must drop to 0 in lockstep');
    assert.equal(sEnd.counts.fee_drift_sales, 0, 'Summary count must drop to 0 in lockstep');

    const auditCtx = await loadSaleAuditDiscrepancyContext(db, USER_ID);
    assert.equal(auditCtx.noLabelSaleIds.get('sale-ff-4')?.reason, 'Buyer picked up in person');
    assert.equal(auditCtx.manualLabelSaleIds.get('sale-ff-3')?.cost, 7.45);
  });

  it('AC2: deep link builds /outpost/sales?tab=fees&sale_id=<id>, App router strips query params on first paint, and Open Item routes to Sale (listing) tab', () => {
    assert.equal(buildFeesDeepLink('sale-ff-1'), 'sales?tab=fees&sale_id=sale-ff-1');
    assert.equal(buildFeesDeepLink(''), 'sales?tab=fees');
    assert.equal(resolveAttentionOpenTarget('sale_fee_discrepancy').tab, 'listing');

    const appSrc = fs.readFileSync(path.join(__dirname, '../src/App.jsx'), 'utf8');
    assert.ok(appSrc.includes("split('?')[0].split('#')[0]"), 'getViewFromPathname must strip query/hash to prevent Dashboard flash');
    assert.ok(appSrc.includes('`${window.location.pathname}${window.location.search}`'), 'navigateTo must compare full pathname+search');

    const salesSrc = fs.readFileSync(path.join(__dirname, '../src/components/SalesLogView.jsx'), 'utf8');
    assert.ok(salesSrc.includes("get('sale_id')"), 'SalesLogView must read sale_id query param');
    assert.ok(salesSrc.includes('highlightSaleId={highlightSaleId}'), 'SalesLogView must forward highlightSaleId to FeesPayoutsTab');

    const feesSrc = fs.readFileSync(path.join(__dirname, '../src/components/operations/FeesPayoutsTab.jsx'), 'utf8');
    assert.ok(feesSrc.includes('fee-variance-row-${v.id}'), 'FeesPayoutsTab must tag variance rows for scroll + highlight');
    assert.ok(feesSrc.includes('scrollIntoView'), 'FeesPayoutsTab must scroll target sale row into view');
  });

  it('AC3: soldReconciliation passes (env, accessToken, orderId) in exact order and fresh sale auto-reconciles with zero warning', async () => {
    const receivedArgs = [];
    seedItemAndSale(db, {
      itemId: 'item-fresh', sku: 'OP-FRESH-1', itemName: 'Fresh Sold Bat',
      saleId: 'sale-fresh-1', saleDate: '2026-12-28', orderId: '09-99999-88888',
      gross: 60, fees: 0, label: 0, feeReconciledAt: null
    });

    let savedFinance = null;
    const res = await reconcileSoldEbaySales(env, USER_ID, {
      accessToken: 'tok-fresh',
      nowMs: new Date('2026-12-29T12:00:00Z').getTime(),
      fetchFinancesFn: async (aEnv, aToken, aOrderId) => {
        receivedArgs.push({ hasDb: Boolean(aEnv?.DB), token: aToken, orderId: aOrderId });
        return {
          finances_available: true,
          order_id: aOrderId,
          final_value_fee: 8.16,
          regulatory_fee: 0.24,
          promoted_listing_fee: 0,
          payment_processing_fee: 0,
          shipping_label_cost: 9.10
        };
      },
      reconcileSaveFn: async (_env, _uid, _item, _order, financeData) => {
        savedFinance = financeData;
        db._raw.prepare(`
          UPDATE auction_sales
          SET platform_fees_amt = ?, actual_shipping_cost = ?, fee_reconciled_at = '2026-12-29 12:00:00'
          WHERE id = 'sale-fresh-1'
        `).run(financeData.final_value_fee + financeData.regulatory_fee, financeData.shipping_label_cost);
      }
    });

    assert.equal(receivedArgs.length, 1);
    assert.deepEqual(receivedArgs[0], { hasDb: true, token: 'tok-fresh', orderId: '09-99999-88888' });
    assert.equal(res.updated, 1);
    assert.equal(savedFinance.shipping_label_cost, 9.10);

    await runAttentionDetection(env, USER_ID, { mode: 'd1_only', trigger: 'manual', nowMs: new Date('2026-12-29T12:05:00Z').getTime() });
    const q = await getAttentionQueue(db, USER_ID, { status: 'open', rule: ATTENTION_RULES.SALE_FEE_DISCREPANCY });
    const p = await getOperationsPayoutsAndFees(db, USER_ID);
    assert.equal(q.items.length, 0);
    assert.equal(p.fee_variances.length, 0);
  });

  it('AC4: SSR smoke test confirms zero em dashes, OPS_TABS === 5, and zero raw scope/API/HTTP leaks', async () => {
    const cleanReason = sanitizeAutoCheckReason('HTTP 403 sell.finances https://apiz.ebay.com/sell/finances/v1/transaction');
    assert.equal(/\bHTTP\b|\bsell\.finances\b|https?:\/\//i.test(cleanReason), false);
    assert.ok(formatAutoCheckExplanation(cleanReason).startsWith('Automatic check could not finish this one because '));

    const tmpOut = path.join(__dirname, `.tmp-feefix-ssr-${Date.now()}.mjs`);
    let html = '';
    try {
      await esbuild.build({
        entryPoints: [path.join(__dirname, '../src/components/attention/FeeDiscrepancyFixPanel.jsx')],
        bundle: true,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        packages: 'external',
        outfile: tmpOut
      });
      const { FeeDiscrepancyFixPanel } = await import(pathToFileURL(tmpOut).href);
      html = renderToStaticMarkup(
        React.createElement(FeeDiscrepancyFixPanel, {
          item: { id: 'att-1', evidence: { sale_id: 'sale-1' } },
          state: {
            loading: false,
            applying: false,
            savingLabel: false,
            error: '',
            preview: {
              preview_token: 'tok',
              candidates: [{
                sale_id: 'sale-1',
                label_missing: true,
                before: { platform_fees_amt: 5, promoted_listing_fee: 0, actual_shipping_cost: 0, net_profit: 20 },
                after: { platform_fees_amt: 7, promoted_listing_fee: 0, actual_shipping_cost: 0, net_profit: 18 }
              }],
              sale_statuses: [{
                sale_id: 'sale-1',
                status: 'label_missing',
                label_missing: true,
                message: 'No shipping label cost was found in eBay Finances for this sale.'
              }]
            }
          }
        })
      );
    } finally {
      try { fs.unlinkSync(tmpOut); } catch (_) {}
    }
    assert.ok(html.includes('Apply eBay amounts'));
    assert.ok(html.includes('Enter label cost'));
    assert.ok(html.includes('No label bought'));
    assert.ok(html.includes('$0.00 cost'));
    assert.equal(html.includes('\u2014'), false);
    assert.equal(/\bsell\.finances\b|\bHTTP\s*\d{3}\b/i.test(html), false);

    // Regression: rendered Attention card evidence omits buyer: handle leaks while keeping order ID chips
    const evidenceChips = formatEvidenceEntries({
      sku: 'OP-FF-0001',
      item_name: 'Signed Bat One',
      ebay_order_id: '01-11111-11111',
      sale_date: '2026-12-10',
      gross_sale_price: 100,
      recorded_platform_fees: 8.0,
      recorded_shipping_cost: 5.0,
      buyer_handle: 'private_buyer_handle_leak'
    }, { skipHeaderDuplicates: true });
    const renderedChips = evidenceChips.map(e => `${e.label}: ${e.value}`).join(' | ');
    assert.equal(evidenceChips.some(e => e.key === 'buyer_handle'), false);
    assert.equal(/private_buyer_handle_leak|\bbuyer:/i.test(renderedChips), false);
    assert.ok(renderedChips.includes('eBay Order ID: 01-11111-11111'));
    assert.ok(renderedChips.includes('Sale Date: 2026-12-10'));
    assert.equal(renderedChips.includes('\u2014'), false);

    // Zero em dashes & OPS_TABS === 5 across touched files
    const salesSrc = fs.readFileSync(path.join(__dirname, '../src/components/SalesLogView.jsx'), 'utf8');
    const opsTabsMatch = salesSrc.match(/const OPS_TABS = \[([\s\S]*?)\];/);
    assert.ok(opsTabsMatch);
    assert.equal((opsTabsMatch[1].match(/\bid:\s*'/g) || []).length, 5);

    const files = [
      '../functions/utils/feeDiscrepancy.js',
      '../functions/utils/soldReconciliation.js',
      '../functions/utils/ebayOperations.js',
      '../functions/api/ebay/operations.js',
      '../functions/api/sales/[id].js',
      '../functions/utils/attentionEngine.js',
      '../src/App.jsx',
      '../src/utils/attentionHelpers.js',
      '../src/components/SalesLogView.jsx',
      '../src/components/operations/FeesPayoutsTab.jsx',
      '../src/components/attention/FeeDiscrepancyFixPanel.jsx',
      '../src/components/AttentionView.jsx'
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.equal(content.includes('\u2014'), false, `Found em dash in ${rel}`);
    }
  });
});
