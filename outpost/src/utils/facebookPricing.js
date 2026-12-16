/**
 * Fee-adjusted Facebook Marketplace vs. eBay Net Proceeds Pricing Helper.
 * Built on pricingMetrics.js & feeEngine.js with Guardrail #2 safety for missing/zero landed_cost.
 */
import { round2 } from '../../functions/utils/auction.js';
import { getItemFloorMetrics } from './pricingMetrics.js';
import { computeFeeBreakdown } from './feeEngine.js';

export function computeFacebookLocalPricing(item = {}, options = {}) {
  const metrics = getItemFloorMetrics(item);
  const landedCost = Number.isFinite(metrics.landedCost) ? Math.max(0, round2(metrics.landedCost)) : 0;
  const hasCostBasis = landedCost > 0;

  const rawOverrideEbay = options.ebayListPrice ?? options.price ?? null;
  const candidateEbay = (rawOverrideEbay !== null && rawOverrideEbay !== undefined && rawOverrideEbay !== '' && Number(rawOverrideEbay) > 0)
    ? Number(rawOverrideEbay)
    : (metrics.listPrice > 0
        ? metrics.listPrice
        : Number(item?.suggested_list_price || item?.buy_it_now_price || item?.min_sell_price || 0));

  const targetNetFallback = Number(options.targetNet ?? item?.target_net ?? 0);
  const ebayListPrice = Number.isFinite(candidateEbay) && candidateEbay > 0
    ? round2(candidateEbay)
    : (Number.isFinite(targetNetFallback) && targetNetFallback > 0
        ? Math.ceil(((targetNetFallback + 0.40) / 0.864) * 1.12)
        : 0);

  const ebayBreakdown = ebayListPrice > 0
    ? computeFeeBreakdown({
        sellPrice: ebayListPrice,
        cogs: landedCost,
        platform_fee_pct: metrics.platformFeePct,
        platform_flat_fee: metrics.platformFlatFee,
        ebay_promoted_rate: metrics.adFeePct,
        buyer_shipping_cost: metrics.buyerShipping,
        est_shipping_cost: metrics.estShippingCost
      })
    : { netProceeds: 0, netProfit: 0, platformFees: 0, adFees: 0, estShippingCost: 0 };

  const ebayNetProceeds = Number.isFinite(ebayBreakdown.netProceeds) ? Math.max(0, round2(ebayBreakdown.netProceeds)) : 0;
  const ebayNetProfit = (ebayListPrice > 0 && hasCostBasis && Number.isFinite(ebayBreakdown.netProfit))
    ? round2(ebayBreakdown.netProfit)
    : null;

  let suggestedLocalPrice = 0;
  let minimumAcceptablePrice = 0;
  let needsCostBasisPrompt = false;
  let costBasisNotice = '';

  if (!hasCostBasis) {
    needsCostBasisPrompt = true;
    costBasisNotice = 'Landed cost is $0 or unset - showing eBay List - 10% fallback. Add cost basis to unlock floor protection.';
    suggestedLocalPrice = ebayListPrice > 0 ? Math.max(1, Math.round(ebayListPrice * 0.90)) : 0;
    minimumAcceptablePrice = suggestedLocalPrice > 0 ? Math.max(1, round2(suggestedLocalPrice * 0.90)) : 0;
  } else if (ebayListPrice > 0) {
    const tenPctDiscount = Math.round(ebayListPrice * 0.90);
    const netBeatTarget = Math.ceil(Math.max(landedCost, ebayNetProceeds * 1.05));
    const floored = Math.max(Math.ceil(landedCost), tenPctDiscount >= ebayNetProceeds ? tenPctDiscount : netBeatTarget);
    suggestedLocalPrice = Math.min(ebayListPrice, Math.max(Math.ceil(landedCost), floored));
    minimumAcceptablePrice = Math.max(round2(landedCost), round2(Math.min(suggestedLocalPrice, Math.max(landedCost, ebayNetProceeds))));
  } else {
    suggestedLocalPrice = Math.ceil(landedCost * 1.25);
    minimumAcceptablePrice = round2(landedCost);
  }

  const customLocal = options.localPrice !== undefined && options.localPrice !== null && options.localPrice !== ''
    ? Number(options.localPrice)
    : null;
  const activeLocalPrice = (customLocal !== null && Number.isFinite(customLocal) && customLocal > 0)
    ? round2(customLocal)
    : suggestedLocalPrice;

  const buyerSavings = (ebayListPrice > 0 && activeLocalPrice > 0)
    ? Math.max(0, round2(ebayListPrice - activeLocalPrice))
    : 0;
  const buyerSavingsPct = (ebayListPrice > 0 && buyerSavings > 0)
    ? round2((buyerSavings / ebayListPrice) * 100)
    : 0;

  // Local cash pickup: 0% FB fee, $0 shipping label
  const localNetProceeds = round2(activeLocalPrice);
  const localNetProfit = (hasCostBasis && localNetProceeds > 0)
    ? round2(localNetProceeds - landedCost)
    : null;
  const extraSellerProfit = (ebayListPrice > 0 && localNetProceeds > 0)
    ? round2(localNetProceeds - ebayNetProceeds)
    : 0;

  return {
    hasCostBasis,
    needsCostBasisPrompt,
    costBasisNotice,
    landedCost,
    breakEvenFloor: Number.isFinite(metrics.breakEvenFloor) ? round2(metrics.breakEvenFloor) : 0,
    ebayListPrice,
    ebayNetProceeds,
    ebayNetProfit,
    ebayFeeAndShipDrag: ebayListPrice > 0 ? Math.max(0, round2(ebayListPrice - ebayNetProceeds)) : 0,
    suggestedLocalPrice,
    activeLocalPrice,
    minimumAcceptablePrice,
    buyerSavings,
    buyerSavingsPct,
    localNetProceeds,
    localNetProfit,
    extraSellerProfit
  };
}
