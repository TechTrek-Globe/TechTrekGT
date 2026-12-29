import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  TrendingUp, ChevronDown, ChevronUp, Search, Loader2,
  AlertCircle, ExternalLink, Check, DollarSign
} from 'lucide-react';
import { fetchLiveComps } from '../../utils/auctionApi';
import { buildStructuredCompQuery } from '../../utils/ebaySearch';
import { getItemFloorMetrics } from '../../utils/pricingMetrics';
import { computeCompsSummary } from '../../utils/ebayEnrichment';
import { evaluateApplyPriceGuard } from '../../../functions/utils/pricingComps.js';

export function LiveCompsMarginDrawer({
  item,
  title,
  athlete,
  productType,
  authenticator,
  targetNet,
  onApplyTargetPrice
}) {
  const [expanded, setExpanded] = useState(false);
  const defaultQuery = useMemo(() => buildStructuredCompQuery({
    ...(item || {}),
    item_name: title || item?.item_name || '',
    athlete_person: athlete || item?.athlete_person || '',
    category: productType || item?.category || '',
    authenticator: authenticator || item?.authenticator || ''
  }), [item, title, athlete, productType, authenticator]);

  const [query, setQuery] = useState(defaultQuery);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [compsSummary, setCompsSummary] = useState(null);
  const [appliedLabel, setAppliedLabel] = useState('');
  const compsReqIdRef = useRef(0);

  // Keep query seeded cleanly when switching items
  useEffect(() => {
    setQuery(defaultQuery);
    setCompsSummary(null);
    setErrorMsg('');
    setAppliedLabel('');
  }, [item?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const metrics = useMemo(() => getItemFloorMetrics(item), [item]);

  const medianBasisKind = compsSummary && compsSummary.soldCount > 0 ? 'landed' : 'price-only';

  const handleFetchComps = async () => {
    const cleanQ = (query || defaultQuery || '').trim();
    if (!cleanQ) {
      setErrorMsg('Enter a search query to check live eBay comps.');
      return;
    }
    const reqId = ++compsReqIdRef.current;
    setLoading(true);
    setErrorMsg('');
    setExpanded(true);
    try {
      const res = await fetchLiveComps(cleanQ, item?.id || null);
      if (reqId !== compsReqIdRef.current) return;
      const summary = computeCompsSummary(res);
      setCompsSummary(summary);
    } catch (e) {
      if (reqId !== compsReqIdRef.current) return;
      setErrorMsg(e?.message || 'Failed to load live eBay comps.');
    } finally {
      if (reqId === compsReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  const applyPrice = (val, label) => {
    if (!Number.isFinite(val) || val <= 0 || !onApplyTargetPrice) return;
    onApplyTargetPrice(Number(val).toFixed(2));
    setAppliedLabel(label);
    setTimeout(() => setAppliedLabel(''), 2500);
  };

  const activeAskPrice = Number(targetNet) > 0
    ? Number(targetNet)
    : Number(item?.current_list_price || item?.suggested_list_price || item?.min_sell_price || 0);

  const floorDiff = (compsSummary?.median && metrics.breakEvenFloor > 0)
    ? compsSummary.median - metrics.breakEvenFloor
    : null;
  const medianGuard = compsSummary?.median != null
    ? evaluateApplyPriceGuard({
        targetPrice: compsSummary.median,
        item,
        minSellPrice: metrics.breakEvenFloor,
        soldAvg: compsSummary.soldAvg,
        median: compsSummary.median
      })
    : null;
  const avgGuard = compsSummary?.soldAvg != null
    ? evaluateApplyPriceGuard({
        targetPrice: compsSummary.soldAvg,
        item,
        minSellPrice: metrics.breakEvenFloor,
        soldAvg: compsSummary.soldAvg,
        median: compsSummary.median
      })
    : null;

  return (
    <div className="rounded-xl bg-slate-900/85 border border-slate-800 overflow-hidden">
      <div
        onClick={() => setExpanded(prev => !prev)}
        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-slate-950/60 hover:bg-slate-900/80 transition-colors cursor-pointer select-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          <TrendingUp className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          <span className="text-xs font-bold text-slate-200 truncate">
            Live Comps &amp; Margin Check
          </span>
          {compsSummary && (
            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
              {compsSummary.soldCount > 0
                ? `${compsSummary.soldCount} Sold (Med $${(compsSummary.median || compsSummary.soldAvg || 0).toFixed(2)})`
                : `${compsSummary.activeCount} Active`}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0" onClick={e => e.stopPropagation()}>
          <button
            type="button"
            onClick={handleFetchComps}
            disabled={loading}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-cyan-200 bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 disabled:opacity-50 flex items-center gap-1 cursor-pointer"
          >
            {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Search className="w-3 h-3" />}
            <span>{loading ? 'Checking...' : 'Check Live Comps'}</span>
          </button>
          <button
            type="button"
            onClick={() => setExpanded(prev => !prev)}
            className="p-1 text-slate-400 hover:text-slate-200 cursor-pointer"
            aria-label="Toggle live comps drawer"
          >
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="p-3.5 border-t border-slate-800 space-y-3 bg-slate-950/50">
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleFetchComps(); } }}
              placeholder={defaultQuery || 'Search eBay sold & active comps...'}
              className="flex-1 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
            />
            <button
              type="button"
              onClick={handleFetchComps}
              disabled={loading}
              className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
              <span>Search Comps</span>
            </button>
          </div>

          {errorMsg && (
            <div className="p-2.5 rounded-lg bg-rose-950/50 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span className="flex-1">{errorMsg}</span>
            </div>
          )}

          {compsSummary && (
            <div className="space-y-3">
              {compsSummary.notice && compsSummary.soldCount === 0 && compsSummary.activeCount === 0 && (
                <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/30 text-amber-200 text-xs">
                  {compsSummary.notice}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono tabular-nums">
                <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase">Sold Avg ({compsSummary.soldCount}) (landed)</div>
                  <div className="font-bold text-emerald-400">
                    {compsSummary.soldAvg != null ? `$${compsSummary.soldAvg.toFixed(2)}` : '--'}
                  </div>
                </div>
                <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase">Market median ({medianBasisKind})</div>
                  <div className="font-bold text-cyan-300">
                    {compsSummary.median != null ? `$${compsSummary.median.toFixed(2)}` : '--'}
                  </div>
                </div>
                <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase">Market range</div>
                  <div className="font-bold text-slate-200">
                    {(compsSummary.minPrice != null && compsSummary.maxPrice != null)
                      ? `$${compsSummary.minPrice.toFixed(0)} - $${compsSummary.maxPrice.toFixed(0)}`
                      : '--'}
                  </div>
                </div>
                <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800">
                  <div className="text-[10px] text-slate-500 uppercase">vs Break-Even</div>
                  <div className={`font-bold ${floorDiff != null && floorDiff < 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                    {floorDiff != null
                      ? `${floorDiff >= 0 ? '+' : ''}$${floorDiff.toFixed(2)}`
                      : (activeAskPrice > 0 ? `$${activeAskPrice.toFixed(2)} Ask` : '--')}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {compsSummary.median != null && (
                    <button
                      type="button"
                      disabled={Boolean(medianGuard?.blocked)}
                      title={medianGuard?.blocked ? medianGuard.warningMessage : 'Apply market median'}
                      onClick={() => applyPrice(compsSummary.median, 'median')}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
                    >
                      {appliedLabel === 'median' ? <Check className="w-3 h-3 text-emerald-400" /> : <DollarSign className="w-3 h-3" />}
                      <span>Use Median ({medianBasisKind}) (${compsSummary.median.toFixed(2)})</span>
                    </button>
                  )}
                  {compsSummary.soldAvg != null && (
                    <button
                      type="button"
                      disabled={Boolean(avgGuard?.blocked)}
                      title={avgGuard?.blocked ? avgGuard.warningMessage : 'Apply sold average'}
                      onClick={() => applyPrice(compsSummary.soldAvg, 'avg')}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
                    >
                      {appliedLabel === 'avg' ? <Check className="w-3 h-3" /> : <DollarSign className="w-3 h-3" />}
                      <span>Use Sold Avg (landed) (${compsSummary.soldAvg.toFixed(2)})</span>
                    </button>
                  )}
                </div>

                {compsSummary.ebaySearchUrl && (
                  <a
                    href={compsSummary.ebaySearchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[11px] font-semibold text-cyan-400 hover:text-cyan-300 flex items-center gap-1"
                  >
                    <span>Verify Sold on eBay</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
              {(medianGuard?.blocked || avgGuard?.blocked) && (
                <div className="p-2 rounded-lg bg-rose-950/50 border border-rose-500/40 text-rose-200 text-[11px]" role="alert">
                  {medianGuard?.blocked ? medianGuard.warningMessage : avgGuard?.warningMessage}
                </div>
              )}

              {compsSummary.sampleSold.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                    Recent Sold Matches
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {compsSummary.sampleSold.map((comp, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900/70 border border-slate-800 text-[11px]">
                        <span className="text-slate-300 truncate flex-1">{comp.title || 'Sold Listing'}</span>
                        <span className="font-mono font-bold text-emerald-400 shrink-0">
                          {comp.price != null ? `$${Number(comp.price).toFixed(2)}` : '--'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
