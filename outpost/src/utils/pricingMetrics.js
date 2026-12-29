/**
 * Pricing metrics calculation engine for List Price Breakdown and Floor Cost Metrics.
 * Pure functions with zero side effects.
 *
 * Formulas:
 * 1. True Net Profit: listPrice - platformFees - adFees - landedCost
 * 2. Margin %: (True Net Profit / listPrice) * 100
 * 3. ROI %: (True Net Profit / landedCost) * 100
 * 4. Break-even Floor Price (0% profit):
 *    (landedCost + estShippingCost + platformFlatFee) / (1 - platformFeePct - adFeePct)
 *    Matches canonical computePricingFloors from functions/utils/auction.js (T-10 item 1).
 *    Business rule: buyer-paid shipping does NOT offset or burden the item floor.
 * 5. Min Target Margin Floor:
 *    (landedCost + estShippingCost + platformFlatFee) / (1 - platformFeePct - adFeePct - targetMarginPct)
 */

import { round2, computePricingFloors, resolveVineLandingCost } from '../../functions/utils/auction.js';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT
} from '../../functions/utils/constants.js';
import { computeFeeBreakdown, computeTargetPriceFromMargin, normalizeRateDecimal } from './feeEngine.js';

export function getItemFloorMetrics(item) {
  if (!item) {
    return {
      hasPrice: false,
      listPrice: 0,
      landed: 0,
      landedCost: 0,
      acquisition: 0,
      proratedShip: 0,
      proratedTax: 0,
      proratedDiscount: 0,
      addonCost: 0,
      platformFeePct: DEFAULT_PLATFORM_FEE_PCT,
      platformFlatFee: DEFAULT_PLATFORM_FLAT_FEE,
      platformFees: 0,
      adFeePct: 0,
      adFees: 0,
      trueNetProfit: 0,
      marginPct: 0,
      marginDecimal: 0,
      roiPct: 0,
      roiDecimal: 0,
      breakEven: 0,
      breakEvenFloor: 0,
      targetDecimal: DEFAULT_TARGET_MARGIN_PCT,
      targetMarginPct: DEFAULT_TARGET_MARGIN_PCT,
      targetFloor: 0,
      targetMarginFloor: 0,
      bundleChildren: [],
      bundleChildrenCost: 0,
      isTiedChild: false,
      bundleParentName: null,
      breakdown: null
    };
  }

  const vineCost = resolveVineLandingCost(item);
  const trueCost = Number(item.true_total_cost) || 0;
  const unitPrice = Number(item.unit_price) || 0;
  const proratedShip = Number(item.prorated_shipping || 0);
  const proratedTax = vineCost ? 0 : Number(item.prorated_tax || 0);
  const proratedDiscount = Math.abs(Number(item.prorated_discount || 0));
  const addonCost = round2(Number(item.addon_cost || 0));
  const hasProration = proratedShip > 0 || proratedTax > 0 || proratedDiscount > 0;
  const acquisition = vineCost
    ? vineCost.unitPrice
    : round2(
        unitPrice > 0
          ? unitPrice
          : (hasProration ? Math.max(0, trueCost - proratedShip - proratedTax + proratedDiscount) : trueCost)
      );

  const baseLandedCost = vineCost
    ? vineCost.trueTotalCost
    : round2(trueCost > 0 ? trueCost : unitPrice);
  const bundleChildren = Array.isArray(item.bundle_children) ? item.bundle_children : [];
  const bundleChildrenCost = round2(bundleChildren.reduce((s, c) => s + (Number(c.true_total_cost) || 0), 0));
  const explicitBundleLanded = bundleChildren.length === 0 && Number(item.bundle_landed_cost) > 0
    ? round2(Number(item.bundle_landed_cost))
    : 0;
  const landedCost = round2(
    bundleChildren.length > 0
      ? baseLandedCost + bundleChildrenCost
      : (explicitBundleLanded > baseLandedCost ? explicitBundleLanded : baseLandedCost)
  );
  const isTiedChild = Boolean(item.bundle_parent_id);
  const bundleParentName = item.bundle_parent?.item_name || null;

  const rawListPrice = item.current_list_price;
  const listPrice = (rawListPrice !== null && rawListPrice !== undefined && rawListPrice !== '' && !isNaN(Number(rawListPrice)))
    ? Math.max(0, round2(rawListPrice))
    : 0;
  const hasPrice = listPrice > 0;

  // Platform Fee % (normalized decimal)
  const rawPlatformFeePct = item.platform_fee_pct != null && item.platform_fee_pct !== ''
    ? Number(item.platform_fee_pct)
    : DEFAULT_PLATFORM_FEE_PCT;
  const platformFeePct = normalizeRateDecimal(rawPlatformFeePct);

  // Platform Flat Fee
  const platformFlatFee = round2(
    item.platform_flat_fee != null && item.platform_flat_fee !== ''
      ? Number(item.platform_flat_fee)
      : DEFAULT_PLATFORM_FLAT_FEE
  );

  // Promoted Ad Fee % (normalized decimal)
  const rawBoost = item.ebay_promoted_rate ?? item.boost_pct ?? 0;
  const adFeePct = normalizeRateDecimal(rawBoost);

  // Target Margin % (normalized decimal)
  const rawTarget = item.target_margin_pct != null && item.target_margin_pct !== ''
    ? Number(item.target_margin_pct)
    : DEFAULT_TARGET_MARGIN_PCT;
  const targetMarginPct = normalizeRateDecimal(rawTarget);

  // Buyer shipping paid (tied child items are not shipped separately)
  const buyerShipping = isTiedChild
    ? 0
    : Math.max(
        0,
        Number(item.buyer_shipping_cost ?? item.shipping_charged ?? item.buyer_shipping_paid ?? 0) || 0
      );

  // 1. Platform & Ad Fees at listPrice
  // Final Value Fee applies to (listPrice + buyerShipping) plus flat fee
  const platformFees = (hasPrice && !isTiedChild) ? round2(((listPrice + buyerShipping) * platformFeePct) + platformFlatFee) : 0;
  const adFees = (hasPrice && !isTiedChild) ? round2(listPrice * adFeePct) : 0;

  const estShippingCost = isTiedChild ? 0 : Math.max(0, Number(item.est_shipping_cost) || 0);

  const breakdown = computeFeeBreakdown({
    sellPrice: listPrice,
    cogs: landedCost,
    platform_fee_pct: platformFeePct,
    platform_flat_fee: platformFlatFee,
    ebay_promoted_rate: adFeePct,
    buyer_shipping_cost: buyerShipping,
    est_shipping_cost: estShippingCost
  });

  // 1. True Net Profit: includes buyerShipping revenue and estShippingCost label
  const trueNetProfit = hasPrice ? round2(breakdown.netProfit) : 0;

  // 2. Margin %: (True Net Profit / listPrice) * 100
  const marginPct = (hasPrice && listPrice > 0) ? round2((trueNetProfit / listPrice) * 100) : 0;

  // 3. ROI %: (True Net Profit / landedCost) * 100
  const roiPct = (hasPrice && landedCost > 0) ? round2((trueNetProfit / landedCost) * 100) : 0;

  // 4. Break-even Floor Price (0% profit) accounting for buyer-paid shipping
  const floorCalc = isTiedChild
    ? { min_sell_price: 0 }
    : computePricingFloors({
        true_total_cost: landedCost,
        est_shipping_cost: estShippingCost,
        buyer_shipping_cost: buyerShipping,
        platform_flat_fee: platformFlatFee,
        platform_fee_pct: platformFeePct,
        boost_pct: adFeePct,
        target_margin_pct: 0
      });
  const computedBreakEven = floorCalc.min_sell_price ?? 0;
  const breakEvenFloor = isTiedChild
    ? 0
    : (Number(item.floor_price || 0) > 0
        ? round2(Number(item.floor_price))
        : computedBreakEven);

  // 5. Min Target Margin Floor via unified feeEngine calculation
  const targetMarginFloor = isTiedChild
    ? 0
    : computeTargetPriceFromMargin(
        landedCost,
        targetMarginPct,
        platformFeePct,
        adFeePct,
        estShippingCost,
        platformFlatFee,
        buyerShipping
      );

  return {
    hasPrice: isTiedChild ? false : hasPrice,
    listPrice: isTiedChild ? 0 : listPrice,
    buyerTotalPrice: (isTiedChild || !hasPrice) ? 0 : round2(listPrice + buyerShipping),
    isTiedChild,
    bundleParentName,
    buyerShipping,
    estShippingCost,
    landed: landedCost,
    landedCost,
    acquisition,
    proratedShip,
    proratedTax: round2(proratedTax),
    proratedDiscount: round2(proratedDiscount),
    addonCost,
    platformFeePct,
    platformFlatFee,
    platformFees,
    adFeePct,
    adFees,
    trueNetProfit,
    marginPct,
    marginDecimal: breakdown.marginPct,
    roiPct,
    roiDecimal: breakdown.roiPct,
    breakEven: breakEvenFloor,
    breakEvenFloor,
    computedBreakEvenFloor: computedBreakEven,
    hasManualFloorOverride: !isTiedChild && Number(item.floor_price || 0) > 0,
    targetDecimal: targetMarginPct,
    targetMarginPct,
    targetFloor: targetMarginFloor,
    targetMarginFloor,
    bundleChildren,
    bundleChildrenCost,
    breakdown
  };
}

/**
 * Formats an item label for the Offers dropdown with List Price and Floor Price
 * strictly separated from the single canonical pricing helper.
 */
export function formatOfferDropdownLabel(item) {
  if (!item) return '';
  const m = getItemFloorMetrics(item);
  const skuPrefix = item.sku ? `${item.sku} - ` : '';
  const listLabel = m.hasPrice ? `$${m.listPrice.toFixed(2)}` : 'Unpriced';
  const floorLabel = m.breakEvenFloor > 0 ? `$${m.breakEvenFloor.toFixed(2)}` : '--';
  return `${skuPrefix}${item.item_name || 'Item'} | List: ${listLabel} | Floor: ${floorLabel}`;
}

