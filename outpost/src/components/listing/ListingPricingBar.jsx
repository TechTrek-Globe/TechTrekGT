import React, { useMemo } from 'react';
import { DollarSign, AlertTriangle, TrendingUp } from 'lucide-react';
import { getItemFloorMetrics } from '../../utils/pricingMetrics';
import { computeFacebookLocalPricing } from '../../utils/facebookPricing';

export function ListingPricingBar({ item, targetNet }) {
  const metrics = useMemo(() => getItemFloorMetrics(item), [item]);
  const fbPricing = useMemo(
    () => computeFacebookLocalPricing(item, { targetNet: targetNet ? Number(targetNet) : undefined }),
    [item, targetNet]
  );

  const hasCost = metrics.landedCost > 0;
  const displayList = fbPricing.ebayListPrice > 0 ? `$${fbPricing.ebayListPrice.toFixed(2)}` : '--';
  const displayFloor = metrics.breakEvenFloor > 0 ? `$${metrics.breakEvenFloor.toFixed(2)}` : '--';
  const displayProfit = (fbPricing.ebayListPrice > 0 && hasCost && fbPricing.ebayNetProfit !== null)
    ? `${fbPricing.ebayNetProfit >= 0 ? '+' : ''}$${fbPricing.ebayNetProfit.toFixed(2)}`
    : '--';

  return (
    <div className="px-3.5 py-2.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
          <DollarSign className="w-3.5 h-3.5 text-amber-400" />
          <span>Unit Economics &amp; Margin Baseline</span>
        </div>
        {!hasCost && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
            <AlertTriangle className="w-3 h-3" />
            <span>Add Cost Basis for Floor &amp; Net Profit</span>
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono tabular-nums">
        <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800/80">
          <div className="text-[10px] text-slate-500 uppercase">Landed Cost</div>
          <div className={`font-bold ${hasCost ? 'text-slate-200' : 'text-amber-300'}`}>
            {hasCost ? `$${metrics.landedCost.toFixed(2)}` : '$0.00 (Unset)'}
          </div>
        </div>
        <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800/80">
          <div className="text-[10px] text-slate-500 uppercase">Break-Even Floor</div>
          <div className="font-bold text-amber-300">{displayFloor}</div>
        </div>
        <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800/80">
          <div className="text-[10px] text-slate-500 uppercase">eBay List Target</div>
          <div className="font-bold text-slate-100">{displayList}</div>
        </div>
        <div className="p-2 rounded-lg bg-slate-950/70 border border-slate-800/80">
          <div className="text-[10px] text-slate-500 uppercase flex items-center gap-1">
            <TrendingUp className="w-2.5 h-2.5 text-emerald-400" />
            <span>Est. eBay Net</span>
          </div>
          <div className={`font-bold ${
            fbPricing.ebayNetProfit !== null && fbPricing.ebayNetProfit < 0
              ? 'text-rose-400'
              : 'text-emerald-400'
          }`}>
            {displayProfit}
            {hasCost && fbPricing.ebayListPrice > 0 && metrics.marginPct !== 0
              ? ` (${metrics.marginPct.toFixed(1)}%)`
              : ''}
          </div>
        </div>
      </div>
    </div>
  );
}
