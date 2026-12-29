/**
 * itemSummaryMetrics.js - Canonical derived financial metrics shared by
 * EditModalSummaryBar and EditTabFinancials so there is a single computation.
 * Pure ESM (zero React/DOM/Node imports).
 */

import { getItemFloorMetrics } from './pricingMetrics.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  enforceMinShippingCost
} from '../../functions/utils/constants.js';

export function computeItemSummaryMetrics({ item, form, sale, reconciliation, livePricing } = {}) {
  const f = form || {};
  const it = item || {};
  const isSold = f.status === 'Sold' || it?.status === 'Sold';

  const canonicalPricing = livePricing || getItemFloorMetrics({
    ...it,
    ...f,
    current_list_price: f.current_list_price !== '' ? f.current_list_price : null,
    buyer_shipping_cost: parseFloat(f.buyer_shipping_cost || f.shipping_charged || 0) || 0,
    true_total_cost: f.true_total_cost !== '' ? f.true_total_cost : (it?.true_total_cost ?? 0),
    unit_price: f.unit_price !== '' ? f.unit_price : (it?.unit_price ?? 0),
    floor_price: f.floor_price !== '' ? f.floor_price : null,
    platform_fee_pct: (parseFloat(f.platform_fee_pct) || DEFAULT_PLATFORM_FEE_PCT * 100) / 100,
    platform_flat_fee: parseFloat(f.platform_flat_fee) || DEFAULT_PLATFORM_FLAT_FEE,
    ebay_promoted_rate: parseFloat(f.ebay_promoted_rate) || 0,
    est_shipping_cost: enforceMinShippingCost(f.est_shipping_cost),
    target_margin_pct: (parseFloat(f.target_margin_pct) || 15) / 100
  });

  const effectiveLiveFees = canonicalPricing.breakdown;
  const sellPrice = canonicalPricing.listPrice;
  const shippingCharged = parseFloat(f.buyer_shipping_cost || f.shipping_charged || 0) || 0;
  const isFreeShipping = shippingCharged === 0;

  // Landed Cost (COGS) details
  const basePrice = parseFloat(f.unit_price) || parseFloat(it?.unit_price) || 0;
  const proratedShipping = parseFloat(it?.prorated_shipping) || 0;
  const proratedTax = parseFloat(it?.prorated_tax) || 0;
  const proratedDiscount = parseFloat(it?.prorated_discount) || 0;
  const bundleChildren = Array.isArray(it?.bundle_children) ? it.bundle_children : [];
  const bundleChildrenCost = bundleChildren.reduce((s, c) => s + (Number(c.true_total_cost) || 0), 0);
  const landedCost = canonicalPricing.landedCost;
  const prorationWeight = it?.proration_weight != null ? (Number(it.proration_weight) * 100).toFixed(1) : null;

  // Realized completed sale & reconciled fee ledger
  const toFiniteOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const actualGross = toFiniteOrNull(sale?.gross_sale_price ?? it?.gross_sale_price ?? f.actual_sell_price ?? f.current_list_price) ?? 0;
  const actualBuyerShipping = toFiniteOrNull(sale?.buyer_shipping_paid ?? it?.buyer_shipping_paid ?? f.buyer_shipping_cost) ?? 0;
  const actualTotalGross = actualGross + actualBuyerShipping;

  const actualPromotedFee = toFiniteOrNull(
    reconciliation?.promoted_listing_fee ??
    it?.recon_promoted_listing_fee ??
    sale?.promoted_listing_fee ??
    it?.promoted_listing_fee
  ) ?? 0;

  const actualPaymentProcessingFee = toFiniteOrNull(
    reconciliation?.payment_processing_fee ??
    it?.recon_payment_processing_fee ??
    sale?.payment_processing_amt ??
    it?.payment_processing_amt
  ) ?? 0;

  const actualFvf = toFiniteOrNull(
    reconciliation?.final_value_fee ??
    it?.recon_final_value_fee ??
    sale?.platform_fees_amt ??
    it?.platform_fees_amt
  ) ?? 0;

  const actualShippingLabel = toFiniteOrNull(
    reconciliation?.shipping_label_cost ??
    it?.recon_shipping_label_cost ??
    sale?.actual_shipping_cost ??
    it?.actual_shipping_cost
  ) ?? 0;

  const storedNetProceeds = toFiniteOrNull(sale?.net_proceeds ?? it?.net_proceeds);
  const actualNetProceeds = storedNetProceeds !== null
    ? storedNetProceeds
    : (actualTotalGross - actualFvf - actualPromotedFee - actualPaymentProcessingFee - actualShippingLabel);
  const storedNetProfit = toFiniteOrNull(sale?.net_profit ?? it?.net_profit);
  const actualNetProfit = storedNetProfit !== null
    ? storedNetProfit
    : (actualNetProceeds - landedCost);
  const actualMarginPct = actualTotalGross > 0 ? (actualNetProfit / actualTotalGross) : 0;
  const actualRoiPct = landedCost > 0 ? (actualNetProfit / landedCost) : 0;

  // Floor Price (Break-Even) from single canonical helper
  const breakEvenFloor = canonicalPricing.breakEvenFloor;
  const floorSpread = sellPrice > 0 && breakEvenFloor > 0 ? sellPrice - breakEvenFloor : null;
  const floorSpreadPct = breakEvenFloor > 0 && floorSpread != null ? (floorSpread / breakEvenFloor) : null;

  return {
    isSold,
    canonicalPricing,
    effectiveLiveFees,
    sellPrice,
    shippingCharged,
    isFreeShipping,
    basePrice,
    proratedShipping,
    proratedTax,
    proratedDiscount,
    bundleChildren,
    bundleChildrenCost,
    landedCost,
    prorationWeight,
    actualGross,
    actualBuyerShipping,
    actualTotalGross,
    actualFvf,
    actualPromotedFee,
    actualPaymentProcessingFee,
    actualShippingLabel,
    actualNetProceeds,
    actualNetProfit,
    actualMarginPct,
    actualRoiPct,
    breakEvenFloor,
    floorSpread,
    floorSpreadPct
  };
}
