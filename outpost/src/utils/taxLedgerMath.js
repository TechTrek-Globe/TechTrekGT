/**
 * taxLedgerMath.js - Shared Schedule C tax ledger row math and COGS flags.
 * Pure ESM (zero React/DOM/Worker imports) so functions/api/reports/tax.js
 * and src/components/TaxReportModal.jsx always foot identically.
 */

import { round2 } from '../../functions/utils/auction.js';

export function computeTaxLedgerRow(sale = {}) {
  const gross = round2(Number(sale?.gross_sale_price) || 0);
  const shippingCollected = round2(Number(sale?.buyer_shipping_paid) || 0);
  const cogs = round2(Number(sale?.true_total_cost) || 0);
  const fees = round2(
    (Number(sale?.platform_fees_amt) || 0) +
    (Number(sale?.payment_processing_amt) || 0) +
    (Number(sale?.promoted_listing_fee) || 0)
  );
  const shipCost = round2(Number(sale?.actual_shipping_cost) || 0);
  const netGain = round2(gross + shippingCollected - cogs - fees - shipCost);
  const missingCogs = cogs <= 0;

  return {
    gross,
    shippingCollected,
    cogs,
    fees,
    shipCost,
    netGain,
    missingCogs
  };
}

export function summarizeTaxLedger(sales = []) {
  let gross = 0;
  let shippingCollected = 0;
  let cogs = 0;
  let fees = 0;
  let shipCost = 0;
  let netGain = 0;
  let missingCogsCount = 0;

  for (const sale of Array.isArray(sales) ? sales : []) {
    const row = computeTaxLedgerRow(sale);
    gross += row.gross;
    shippingCollected += row.shippingCollected;
    cogs += row.cogs;
    fees += row.fees;
    shipCost += row.shipCost;
    netGain += row.netGain;
    if (row.missingCogs) missingCogsCount += 1;
  }

  return {
    gross: round2(gross),
    shippingCollected: round2(shippingCollected),
    cogs: round2(cogs),
    fees: round2(fees),
    shipCost: round2(shipCost),
    netGain: round2(netGain),
    missingCogsCount
  };
}
