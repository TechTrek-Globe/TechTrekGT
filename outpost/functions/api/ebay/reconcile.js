import { requireAuth, withAuth, ok, err } from '../../utils/guard.js';
import { computeSaleMetrics } from '../../utils/auction.js';
import { SYNC_OPERATIONS } from '../../utils/syncModel.js';
import { resolveActor, createOperationId, writeSyncAuditSafe } from '../../utils/syncAudit.js';
import {
  getEbayUserToken,
  fetchEbayOrderFinances,
  buildFinancesSummary,
  extractFeeLinesFromTransactions,
  normalizeEbayOrderId,
  ebayOrderIdsEquivalent
} from './tokenHelper.js';

/**
 * POST /api/ebay/reconcile (Legacy alias: "Pull eBay fees")
 *
 * NOTE: Read-only inventory compare ("Reconcile") lives at POST /api/ebay/reconcile-inventory.
 * This route pulls actual eBay fee transactions from the Finances API and updates
 * ebay_fee_reconciliations and auction_sales.
 *
 * Body: { sale_id, ebay_order_id }
 */
export async function onRequestPost(context) {
  const { request, env } = context;
  return withAuth(async () => {
    const payload = await requireAuth(request, env);
    if (!env.DB) return err('Database not available', 500);

    const body = await request.json().catch(() => ({}));
    const { sale_id, ebay_order_id } = body;
    const requestedOrderId = normalizeEbayOrderId(ebay_order_id);

    if (!sale_id) return err('sale_id is required', 400);
    if (!requestedOrderId) return err('ebay_order_id is required', 400);

    // Verify sale ownership
    const sale = await env.DB.prepare(
      'SELECT * FROM auction_sales WHERE id = ? AND user_id = ?'
    ).bind(sale_id, payload.userId).first();

    if (!sale) return err('Sale not found', 404);

    // Retrieve eBay access token directly via tokenHelper (eliminates server-to-server gateway loopback)
    let accessToken;
    try {
      accessToken = await getEbayUserToken(env, payload.userId);
    } catch (e) {
      console.error('[reconcile] eBay authentication failed:', e);
      if (e?.statusCode === 503) return err(e.message, 503);
      const msg = e.message || '';
      if (msg.includes('not connected') || msg.includes('expired')) {
        return err('eBay account not connected or session expired. Please connect your eBay account.', 401);
      }
      return err('eBay authentication failed. Please try reconnecting your account.', 401);
    }

    let finData;
    let resolvedOrderId = requestedOrderId;
    try {
      finData = await fetchEbayOrderFinances(env, accessToken, requestedOrderId);
      // Dual-format matching: retry with the stored order ID when the requested
      // value differs (for example a legacy or synthetic ID stored on the sale).
      const storedOrderId = normalizeEbayOrderId(sale.ebay_order_id);
      if ((!finData || !finData.finances_available) && storedOrderId && !ebayOrderIdsEquivalent(storedOrderId, requestedOrderId)) {
        const storedTry = await fetchEbayOrderFinances(env, accessToken, storedOrderId);
        if (storedTry?.finances_available) {
          finData = storedTry;
          resolvedOrderId = storedOrderId;
        }
      }
    } catch (e) {
      console.error('[reconcile] eBay finances fetch failed:', e);
      return err('Failed to retrieve fee data from eBay Finances API. Please try again.', 502);
    }

    if (!finData || !finData.finances_available) {
      if (finData?.pending_scope_approval) {
        return ok({
          reconciled: false,
          pending_scope_approval: true,
          message: 'eBay Finances API access requires sell.finances scope approval on developer.ebay.com.'
        });
      }
      return err(finData?.error || 'Failed to retrieve fee data from eBay Finances API', 502);
    }

    const finalValueFee = finData.final_value_fee || 0;
    const promotedListingFee = finData.promoted_listing_fee || 0;
    const shippingLabelCost = finData.shipping_label_cost || 0;
    const paymentProcessingFee = finData.payment_processing_fee || 0;
    const regulatoryFee = finData.regulatory_fee || 0;
    const promotedListingRate = finData.promoted_listing_rate ?? null;
    const promotedListingActive = finData.promoted_listing_active || false;
    const transactions = finData.raw || [];

    const actualPlatformFees = parseFloat((finalValueFee + promotedListingFee + paymentProcessingFee + regulatoryFee).toFixed(2));
    const hasLabelTxns = Boolean(finData.has_shipping_label_txns) || shippingLabelCost > 0;
    const actualFees = parseFloat((actualPlatformFees + shippingLabelCost).toFixed(2));
    const estimatedFees = parseFloat(sale.platform_fees_amt || 0);
    const feeDelta = parseFloat((actualPlatformFees - estimatedFees).toFixed(4));

    // Reconciled net profit = gross + buyer shipping - effective shipping label - actual platform fees - true_cost
    const finSellerGross = finData.seller_gross_amount ?? finData.gross_sale_amount ?? 0;
    const gross = parseFloat(sale.gross_sale_price || finSellerGross || 0);
    const effectiveShipping = hasLabelTxns ? shippingLabelCost : parseFloat(sale.actual_shipping_cost || 0);
    const trueCost = parseFloat(sale.true_total_cost || 0);
    const buyerShipping = parseFloat(sale.buyer_shipping_paid || 0);
    const netProceeds = parseFloat((gross + buyerShipping - actualPlatformFees - effectiveShipping).toFixed(2));

    // T-09 item 2: roi_pct comes only from computeSaleMetrics, as a FRACTION.
    // The previous inline `ROUND(? / true_total_cost, 4)` was already a fraction
    // but lived outside the single metrics path, which is how the units drifted
    // in the first place. net_proceeds is passed explicitly, so the metrics
    // derive net_profit and roi_pct from the same reconciled inputs.
    const reconciledMetrics = computeSaleMetrics({
      gross_sale_price: gross,
      buyer_shipping_paid: buyerShipping,
      actual_shipping_cost: effectiveShipping,
      platform_fee_pct: 0,
      platform_flat_fee: 0,
      payment_processing_amt: paymentProcessingFee,
      promoted_listing_fee: promotedListingFee,
      net_proceeds: netProceeds,
      true_total_cost: trueCost
    });
    const reconciledNetProfit = reconciledMetrics.net_profit;
    const reconciledRoi = reconciledMetrics.roi_pct;

    const reconId = `recon-${crypto.randomUUID()}`;
    const existingRecon = await env.DB.prepare(
      'SELECT id FROM ebay_fee_reconciliations WHERE sale_id = ? AND user_id = ?'
    ).bind(sale_id, payload.userId).first();
    const effectiveReconId = existingRecon?.id || reconId;

    const reconStmt = env.DB.prepare(`
      INSERT INTO ebay_fee_reconciliations (
        id, sale_id, user_id, ebay_order_id,
        final_value_fee, promoted_listing_fee, shipping_label_cost,
        payment_processing_fee, regulatory_fee,
        total_ebay_fees, estimated_fees, fee_delta, reconciled_net_profit,
        promoted_listing_rate, promoted_listing_active, finances_api_raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sale_id) DO UPDATE SET
        ebay_order_id          = excluded.ebay_order_id,
        final_value_fee        = excluded.final_value_fee,
        promoted_listing_fee   = excluded.promoted_listing_fee,
        shipping_label_cost    = excluded.shipping_label_cost,
        payment_processing_fee = excluded.payment_processing_fee,
        regulatory_fee         = excluded.regulatory_fee,
        total_ebay_fees        = excluded.total_ebay_fees,
        estimated_fees         = excluded.estimated_fees,
        fee_delta              = excluded.fee_delta,
        reconciled_net_profit  = excluded.reconciled_net_profit,
        promoted_listing_rate  = excluded.promoted_listing_rate,
        promoted_listing_active = excluded.promoted_listing_active,
        finances_api_raw       = excluded.finances_api_raw,
        reconciled_at          = datetime('now')
    `).bind(
      effectiveReconId, sale_id, payload.userId, resolvedOrderId,
      finalValueFee,
      promotedListingFee,
      shippingLabelCost,
      paymentProcessingFee,
      regulatoryFee,
      actualFees, estimatedFees, feeDelta, reconciledNetProfit,
      promotedListingRate,
      promotedListingActive ? 1 : 0,
      buildFinancesSummary(transactions)
    );

    const legacyOrderIdForLines = requestedOrderId && !ebayOrderIdsEquivalent(requestedOrderId, resolvedOrderId)
      ? requestedOrderId
      : null;
    const feeLines = extractFeeLinesFromTransactions(transactions, {
      reconciliationId: effectiveReconId,
      saleId: sale_id,
      userId: payload.userId,
      ebayOrderId: resolvedOrderId,
      legacyOrderId: legacyOrderIdForLines
    });
    const deleteFeeLinesStmt = env.DB.prepare(
      'DELETE FROM ebay_reconciliation_fee_lines WHERE reconciliation_id = ? AND user_id = ?'
    ).bind(effectiveReconId, payload.userId);
    const insertFeeLineStmts = feeLines.map(line => env.DB.prepare(`
      INSERT INTO ebay_reconciliation_fee_lines (
        id, reconciliation_id, sale_id, user_id, ebay_order_id,
        transaction_type, fee_type, amount, description, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      line.id, line.reconciliation_id, line.sale_id, line.user_id, line.ebay_order_id,
      line.transaction_type, line.fee_type, line.amount, line.description, line.occurred_at
    ));

    // Stamp the sale row with reconciled fees, net proceeds, and profit
    const saleUpdateStmt = env.DB.prepare(`
      UPDATE auction_sales SET
        fee_reconciled_at = datetime('now'),
        ebay_order_id = ?,
        platform_fees_amt = ?,
        payment_processing_amt = ?,
        promoted_listing_fee = ?,
        actual_shipping_cost = CASE WHEN ? = 1 THEN ? ELSE actual_shipping_cost END,
        net_proceeds = ?,
        net_profit = ?,
        roi_pct = CASE WHEN true_total_cost > 0 THEN ? ELSE roi_pct END
      WHERE id = ? AND user_id = ?
    `).bind(
      resolvedOrderId,
      parseFloat((finalValueFee + regulatoryFee).toFixed(2)),
      paymentProcessingFee,
      promotedListingFee,
      hasLabelTxns ? 1 : 0, shippingLabelCost,
      netProceeds,
      reconciledNetProfit,
      // T-09: the fraction from computeSaleMetrics. The CASE still preserves the
      // stored value when cost is 0, since ROI is undefined there.
      reconciledRoi,
      sale_id,
      payload.userId
    );

    try {
      const batchStmts = [reconStmt, deleteFeeLinesStmt, ...insertFeeLineStmts, saleUpdateStmt];
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch(batchStmts);
      } else {
        for (const stmt of batchStmts) await stmt.run();
      }
    } catch (dbErr) {
      console.error('[reconcile] Database transaction failed:', dbErr);
      if (!existingRecon) {
        await env.DB.prepare('DELETE FROM ebay_fee_reconciliations WHERE id = ? AND user_id = ?').bind(effectiveReconId, payload.userId).run().catch(() => {});
      }
      await env.DB.prepare(`
        UPDATE auction_sales SET
          fee_reconciled_at = ?,
          ebay_order_id = ?,
          platform_fees_amt = ?,
          payment_processing_amt = ?,
          promoted_listing_fee = ?,
          actual_shipping_cost = ?,
          net_proceeds = ?,
          net_profit = ?,
          roi_pct = ?
        WHERE id = ? AND user_id = ?
      `).bind(
        sale.fee_reconciled_at || null,
        sale.ebay_order_id || null,
        sale.platform_fees_amt || null,
        sale.payment_processing_amt || null,
        sale.promoted_listing_fee || null,
        sale.actual_shipping_cost || null,
        sale.net_proceeds || null,
        sale.net_profit || null,
        sale.roi_pct || null,
        sale_id,
        payload.userId
      ).run().catch(() => {});
      return err('Failed to persist fee reconciliation. Database state restored.', 500);
    }

    // Migration 0019: additive dual-format metadata. Best-effort so databases
    // without the columns yet (or minimal test schemas) still reconcile cleanly.
    try {
      const legacyOrderId = requestedOrderId && !ebayOrderIdsEquivalent(requestedOrderId, resolvedOrderId)
        ? requestedOrderId
        : null;
      await env.DB.prepare(
        `UPDATE auction_sales
         SET ebay_order_id_legacy = COALESCE(ebay_order_id_legacy, ?),
             ebay_order_id_source = COALESCE(ebay_order_id_source, 'manual_reconcile')
         WHERE id = ? AND user_id = ?`
      ).bind(legacyOrderId, sale_id, payload.userId).run();
      await env.DB.prepare(
        `UPDATE ebay_fee_reconciliations
         SET ebay_order_id_legacy = COALESCE(ebay_order_id_legacy, ?)
         WHERE sale_id = ? AND user_id = ?`
      ).bind(legacyOrderId, sale_id, payload.userId).run();
    } catch (metaErr) {
      console.warn('[reconcile] Order ID metadata update skipped:', metaErr?.message || metaErr);
    }

    const actor = resolveActor(request);
    const feeOpId = createOperationId('fees');
    await writeSyncAuditSafe(env, {
      operation_id: feeOpId,
      phase: 'single',
      user_id: payload.userId,
      item_id: sale.item_id || null,
      actor,
      operation: SYNC_OPERATIONS.PULL_EBAY_FEES,
      direction: 'ebay_to_outpost',
      route: '/api/ebay/reconcile',
      changes: [
        { field: 'platform_fees_amt', before: sale.platform_fees_amt, after: parseFloat((finalValueFee + regulatoryFee).toFixed(2)) },
        { field: 'promoted_listing_fee', before: sale.promoted_listing_fee, after: promotedListingFee },
        { field: 'actual_shipping_cost', before: sale.actual_shipping_cost, after: hasLabelTxns ? shippingLabelCost : sale.actual_shipping_cost },
        { field: 'net_profit', before: sale.net_profit, after: reconciledNetProfit }
      ],
      result: 'applied',
      reversible: false,
      irreversible_reason: 'Fee pull stores verified eBay Finances API figures; re-pull from eBay Finances to refresh.'
    });

    return ok({
      reconciled: true,
      operation: SYNC_OPERATIONS.PULL_EBAY_FEES,
      operation_id: feeOpId,
      deprecated_alias: 'POST /api/ebay/reconcile is labeled "Pull eBay fees". Read-only Reconcile is POST /api/ebay/reconcile-inventory.',
      sale_id,
      ebay_order_id: resolvedOrderId,
      fee_breakdown: {
        final_value_fee: finalValueFee,
        promoted_listing_fee: promotedListingFee,
        shipping_label_debits: finData.shipping_label_debits ?? shippingLabelCost,
        shipping_label_credits: finData.shipping_label_credits ?? 0,
        shipping_label_cost: shippingLabelCost,
        has_shipping_label_txns: hasLabelTxns,
        payment_processing_fee: paymentProcessingFee,
        regulatory_fee: regulatoryFee,
        ebay_collected_tax: finData.ebay_collected_tax ?? 0,
        seller_gross_amount: finData.seller_gross_amount ?? gross,
        total_ebay_fees: actualFees
      },
      estimated_fees: estimatedFees,
      fee_delta: feeDelta,
      reconciled_net_profit: reconciledNetProfit,
      promoted_listing_active: promotedListingActive,
      promoted_listing_rate: promotedListingRate
    });
  });
}
